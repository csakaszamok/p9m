import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { checkCreate, OLD_BIND_RULE, Refused, type Host } from '../../../services/dockerFilter/p9mRules'
import { servicesIn } from '../../../services/dockerFilter/images'
import { AUTH_RULE, COMMAND_RULE, ENV_RULE, IMAGE_RULE, MOUNT_RULE, RIGHTS_RULE, RUNTIME_RULE, runtimesOf, SERVICE_RULE } from '../../../services/dockerFilter/sandboxShape'
import { fakeHost, SANDBOX } from '../../helpers/filterHost'
import { createBodies, type CreateBody, withOldMounts } from '../../helpers/composeBodies'
import { compose025, newCompose, oldCompose, OLD_RUNTIME_NAMES, RUNTIME_NAMES, VM_BASE } from '../../helpers/sandboxCompose'
import { withSubpaths } from '../../../services/subpathForm'
import { withMounts } from '../../../services/hostMounts'
import { withLimits } from '../../../services/resources'
import { withDiskLimit } from '../../../services/diskUsage'
import { withSleepSettings } from '../../../services/sleepSettings'
import { withAppsDomain } from '../../../services/appsDomainMigration'
import { movedImage } from '../../../services/imageMigration'
import { runtimeImages, withIsolatedNetwork } from '../../../services/networkMigration'
import { withLogLimitsText } from '../../../services/logMigration'

process.env.RUNTIMES_DIR = './runtimes'
const host = fakeHost()
async function refusal(body: unknown, on: Host = host): Promise<string> {
  try { await checkCreate(body, on) } catch (err) { if (err instanceof Refused) return `${err.rule}: ${err.field}`; throw err }
  return 'passed'
}
/** What the filter says of each service of a compose file */
async function verdicts(compose: string, on: Host = host): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const [service, body] of Object.entries(createBodies(compose, SANDBOX))) out[service] = await refusal(body, on)
  return out
}
const passes = async (compose: string, on: Host = host) => {
  const said = await verdicts(compose, on)
  expect(said).toEqual(Object.fromEntries(Object.keys(said).map(s => [s, 'passed'])))
}

describe.each(RUNTIME_NAMES)('a sandbox made with runtimes/%s.yaml passes, whatever is set on it', rt => {
  const plain = newCompose(rt, SANDBOX)

  it('as it is made: behind the gateway or not, on an engine without start_interval too', async () => {
    await passes(plain)
    expect(Object.keys(createBodies(plain, SANDBOX))).toEqual(expect.arrayContaining(['sandbox', 'frps', 'socat']))
    await passes(newCompose(rt, SANDBOX, { gateway: true }))
    await passes(newCompose(rt, SANDBOX, { gateway: true, oldEngine: true }))
  })
  it.runIf((OLD_RUNTIME_NAMES as readonly string[]).includes(rt))('as 0.25.0 made it: every service with a file of its own is refused, and what the migration makes of it passes', async () => {
    const old = compose025(rt, SANDBOX, { gateway: true }), said = await verdicts(old)
    for (const service of ['sandbox', 'frps', ...(rt === 'kata' ? ['dns'] : [])]) expect(said[service], service).toBe(`${OLD_BIND_RULE}: HostConfig.Binds[0]`)
    expect(said.egress).toBe('not allowed: HostConfig.Binds')
    expect(said.socat).toBe(`${RIGHTS_RULE}: User`)
    await passes(withSubpaths(old, { own: `admin/${SANDBOX}`, stack: 'p9m', roots: [], images: runtimeImages(), system: { system_base: `/var/lib/docker/volumes/p9m_base_${VM_BASE}/_data`, system_dir: `/var/lib/docker/volumes/${SANDBOX}_system/_data` }, enforce: true })!)
  })
  it('its resources, sleep settings and host folders changed', async () => {
    let text = withLimits(plain, { cpus: 1.5, memory: 2 * 1024 ** 3 } as Parameters<typeof withLimits>[1])
    if (rt === 'qemu') text = withDiskLimit(text, 40 * 1024 ** 3)
    for (const idle_timeout of ['off', '30s', '24h']) await passes(withSleepSettings(text, SANDBOX, { idle_timeout, deep_sleep_after: 'off' }))
    await passes(withMounts(text, [{ host: '/mnt/disk/shared', target: '/mnt/shared', readonly: true }, { host: '/mnt/disk/w', target: '/data', readonly: false }], { stack: 'p9m', roots: ['/mnt/disk'] }))
  })
  it('with a host folder, the root itself, and one below a root in another root; as 0.25 mounted it: refused', async () => {
    const mounts = [{ host: '/mnt/disk/a/b c', target: '/mnt/x', readonly: false }, { host: '/mnt/disk/a', target: '/mnt/y', readonly: true }]
    const on = { ...host, mountRoots: ['/mnt/disk', '/mnt/disk/a'] }
    expect((await verdicts(withOldMounts(plain, mounts), on)).sandbox).toMatch(`${OLD_BIND_RULE}: HostConfig.Mounts`)
    for (const roots of [['/mnt/disk'], ['/mnt/disk/a', '/mnt/disk']]) await passes(withMounts(plain, mounts, { stack: 'p9m', roots }), on)
  })
  it('moved to another apps domain, or from an older image', async () => {
    await passes(withAppsDomain(plain, 'X', 'apps.example.com', 'other.example.org'))
    const older = plain.replace(/(foxglove:)\d+\.\d+\.\d+-/, '$10.13.0-')
    expect(older).not.toBe(plain)
    await passes(older)
    await passes(movedImage(older, runtimeImages())!)
  })
})

describe('a sandbox an earlier release made', () => {
  // As the round at the start leaves it: the later migrations come after that
  const old = (file: string) => withSubpaths(oldCompose(fs.readFileSync(path.join(__dirname, 'fixtures', `runtime-${file}.yaml`), 'utf8'), SANDBOX), { own: `admin/${SANDBOX}`, stack: 'p9m', roots: [], images: {}, enforce: true })!
  const network = (text: string) => withIsolatedNetwork(text, SANDBOX, { registryHost: 'registry.example.com', uiHost: 'console.example.com', images: runtimeImages() })

  it('0.12.23 (no relay to the ghcr.io cache) and 0.21.0 pass as they are', async () => {
    for (const file of ['v0.12.23-sysbox', 'v0.21.0-kata']) {
      expect(network(old(file)), file).toBeNull()
      await passes(old(file))
      await passes(withLogLimitsText(old(file)) ?? old(file))
    }
  })
  it('0.12.0: its socat from before the networks were split is refused, and what the network migration makes of it passes', async () => {
    expect((await verdicts(old('v0.12.0-sysbox'))).socat).toBe(`${COMMAND_RULE}: Cmd`)
    const moved = network(old('v0.12.0-sysbox'))!
    expect(moved).toContain('foxglove:0.16')
    await passes(moved)
  })
})

describe('what is not the shape of a runtime is refused', () => {
  const of = (rt: string, service: string, change: (b: CreateBody) => void): CreateBody => {
    const body = createBodies(newCompose(rt, SANDBOX), SANDBOX)[service]
    change(body)
    return body
  }
  const cases: [string, string, string, (b: CreateBody) => void, string][] = [
    ['a sysbox image on runc', 'sysbox', 'sandbox', b => { b.HostConfig.Runtime = '' }, `${RUNTIME_RULE}: HostConfig.Runtime`],
    ['a sysbox image on runc by its name', 'sysbox', 'sandbox', b => { b.HostConfig.Runtime = 'runc' }, `${RUNTIME_RULE}: HostConfig.Runtime`],
    ['a sysbox image on Kata', 'sysbox', 'sandbox', b => { b.HostConfig.Runtime = 'kata' }, `${RUNTIME_RULE}: HostConfig.Runtime`],
    ['a Kata image on sysbox', 'sysbox', 'sandbox', b => { b.Image = 'ghcr.io/csakaszamok/foxglove:0.15.0-kata' }, `${RUNTIME_RULE}: HostConfig.Runtime`],
    ['an image by its digest on runc: which one it is, the name does not say', 'qemu', 'sandbox', b => { b.Image = `ghcr.io/csakaszamok/foxglove:0.15.0-qemu@sha256:${'a'.repeat(64)}` }, `${RUNTIME_RULE}: HostConfig.Runtime`],
    ['a gVisor image on runc, without what only gVisor may have', 'gvisor', 'sandbox', b => { b.HostConfig.Runtime = ''; for (const k of ['CapAdd', 'SecurityOpt', 'MaskedPaths', 'ReadonlyPaths']) delete b.HostConfig[k] }, `${RUNTIME_RULE}: HostConfig.Runtime`],
    ['a gVisor image on Kata', 'gvisor', 'sandbox', b => { b.HostConfig.Runtime = 'kata' }, `${RUNTIME_RULE}: HostConfig.Runtime`],
    ['a Kata image on gVisor', 'gvisor', 'sandbox', b => { b.Image = 'ghcr.io/csakaszamok/foxglove:0.15.0-kata' }, `${RUNTIME_RULE}: HostConfig.Runtime`],
    ['a sysbox image on gVisor', 'gvisor', 'sandbox', b => { b.Image = 'ghcr.io/csakaszamok/foxglove:0.15.0-sysbox' }, `${RUNTIME_RULE}: HostConfig.Runtime`],
    ['frps on gVisor', 'gvisor', 'frps', b => { b.HostConfig.Runtime = 'gvisor' }, `${RUNTIME_RULE}: HostConfig.Runtime`],
    ['socat on gVisor', 'gvisor', 'socat', b => { b.HostConfig.Runtime = 'gvisor' }, `${RUNTIME_RULE}: HostConfig.Runtime`],
    ['dns on gVisor', 'gvisor', 'dns', b => { b.HostConfig.Runtime = 'gvisor' }, `${RUNTIME_RULE}: HostConfig.Runtime`],
    ['frps on sysbox', 'sysbox', 'frps', b => { b.HostConfig.Runtime = 'sysbox-runc' }, `${RUNTIME_RULE}: HostConfig.Runtime`],
    ['a sandbox image as frps', 'qemu', 'frps', b => { b.Image = 'ghcr.io/csakaszamok/foxglove:0.15.0-qemu' }, `${IMAGE_RULE}: Image`],
    ["socat's image as the sandbox", 'sysbox', 'sandbox', b => { b.Image = 'ghcr.io/csakaszamok/socat:1.8.1.3' }, `${IMAGE_RULE}: Image`],
    ['a service no runtime has', 'kata', 'dns', b => { b.HostConfig.Mounts = []; b.Labels['com.docker.compose.service'] = 'other' }, `${SERVICE_RULE}: Labels.com.docker.compose.service`],
    ['no service', 'kata', 'dns', b => { b.HostConfig.Mounts = []; delete b.Labels['com.docker.compose.service'] }, `${SERVICE_RULE}: Labels.com.docker.compose.service`],
    ['the service of another kind of object', 'kata', 'dns', b => { b.HostConfig.Mounts = []; b.Labels['com.docker.compose.service'] = 'constructor' }, `${SERVICE_RULE}: Labels.com.docker.compose.service`],

    ['a command for the sandbox', 'sysbox', 'sandbox', b => { b.Cmd = ['sh'] }, `${COMMAND_RULE}: Cmd`],
    ['an entrypoint for the sandbox', 'qemu', 'sandbox', b => { b.Entrypoint = ['sh'] }, `${COMMAND_RULE}: Entrypoint`],
    ['a user', 'sysbox', 'sandbox', b => { b.User = '1000' }, `${COMMAND_RULE}: User`],
    ['a user for dns, whose image names one', 'kata', 'dns', b => { b.User = '0' }, `${COMMAND_RULE}: User`],
    ['a health check for the sandbox', 'qemu', 'sandbox', b => { b.Healthcheck = { Test: ['CMD-SHELL', 'id'] } }, `${COMMAND_RULE}: Healthcheck`],
    ['another shell for a health check', 'sysbox', 'socat', b => { b.Shell = ['/x'] }, `${COMMAND_RULE}: Shell`],
    ['a working directory', 'sysbox', 'frps', b => { b.WorkingDir = '/tmp' }, `${COMMAND_RULE}: WorkingDir`],
    ['another command for frps', 'sysbox', 'frps', b => { b.Cmd = ['-c', '/tmp/x.toml'] }, `${COMMAND_RULE}: Cmd`],
    ['no command for frps', 'sysbox', 'frps', b => { b.Cmd = null }, `${COMMAND_RULE}: Cmd`],
    ['a command as one text', 'sysbox', 'frps', b => { b.Cmd = '-c /etc/frp/frps.toml' }, `${COMMAND_RULE}: Cmd`],
    ['an entrypoint for frps', 'sysbox', 'frps', b => { b.Entrypoint = ['/bin/sh'] }, `${COMMAND_RULE}: Entrypoint`],
    ['another entrypoint for socat', 'sysbox', 'socat', b => { b.Entrypoint = ['/bin/sh', '-x'] }, `${COMMAND_RULE}: Entrypoint`],
    ['a word more for socat', 'sysbox', 'socat', b => { (b.Cmd as string[]).push('x') }, `${COMMAND_RULE}: Cmd`],
    ["another sandbox's frps behind socat", 'sysbox', 'socat', b => { b.Cmd = (b.Cmd as string[]).map(w => w.replaceAll(`${SANDBOX}-frps`, 'p9m-Y-frps')) }, `${COMMAND_RULE}: Cmd`],
    ['another health check for socat', 'sysbox', 'socat', b => { b.Healthcheck = { Test: ['CMD-SHELL', 'id'] } }, `${COMMAND_RULE}: Healthcheck`],
    ['another command for dns', 'kata', 'dns', b => { b.Cmd = ['-conf', '/x'] }, `${COMMAND_RULE}: Cmd`],

    ['a volume over a program of socat', 'sysbox', 'socat', b => { b.HostConfig.Binds = [`${SANDBOX}_x:/usr/bin`] }, `${MOUNT_RULE}: HostConfig.Binds[0]`],
    ['one more folder in frps', 'sysbox', 'frps', b => { (b.HostConfig.Binds as string[]).push(`${SANDBOX}_x:/x`) }, `${MOUNT_RULE}: HostConfig.Binds[0]`],
    ['a tmpfs in frps', 'sysbox', 'frps', b => { b.HostConfig.Tmpfs = { '/usr': '' } }, `${MOUNT_RULE}: HostConfig.Tmpfs`],
    ['a volume over the program that starts the VM', 'qemu', 'sandbox', b => { (b.HostConfig.Binds as string[]).unshift(`${SANDBOX}_x:/usr/local/bin`) }, `${MOUNT_RULE}: HostConfig.Binds[0]`],
    ['the same, spelled through the VM\'s folder', 'qemu', 'sandbox', b => { b.HostConfig.Mounts = [{ Type: 'volume', Source: `${SANDBOX}_x`, Target: '/vm/rootfs/../../usr/local/bin' }] }, `${MOUNT_RULE}: HostConfig.Mounts[0]`],
    ['an anonymous volume there', 'qemu', 'sandbox', b => { b.Volumes = { '/usr': {} } }, `${MOUNT_RULE}: Volumes`],
    ['a library loaded into the program that starts the VM', 'qemu', 'sandbox', b => { (b.Env as string[]).push('LD_PRELOAD=/vm/rootfs/root/x.so') }, `${ENV_RULE}: Env`],
    ["another place for socat's programs", 'sysbox', 'socat', b => { (b.Env as string[]).push('PATH=/x') }, `${AUTH_RULE}: Env`],
    ["a variable of its own for socat", 'sysbox', 'socat', b => { (b.Env as string[]).push('X=1') }, `${AUTH_RULE}: Env`],
    ["a word its health check's shell would read as an option", 'sysbox', 'socat', b => { b.Env = ['FRPS_API_AUTH=p9m:x -O /tmp/x http://y'] }, `${AUTH_RULE}: Env`],
    ['the same after a new line', 'sysbox', 'socat', b => { b.Env = [`FRPS_API_AUTH=p9m:${'0'.repeat(32)}\n -O /x`] }, `${AUTH_RULE}: Env`],
    ['its variable twice', 'sysbox', 'socat', b => { b.Env = [...b.Env as string[], ...b.Env as string[]] }, `${AUTH_RULE}: Env`],
    ['socat without its variable', 'sysbox', 'socat', b => { b.Env = [] }, `${AUTH_RULE}: Env`],
    ['a variable for frps', 'sysbox', 'frps', b => { b.Env = ['X=1'] }, `${ENV_RULE}: Env`],
    ['a variable for dns', 'kata', 'dns', b => { b.Env = ['X=1'] }, `${ENV_RULE}: Env`],
    ["a value the VM's start script would run", 'qemu', 'sandbox', b => { (b.Env as string[]).push('VM_DOCKER_DISK_MB=a[$(id)]') }, `${ENV_RULE}: Env`],

    ["another test in the health check, spelled test, which Docker takes for Test", 'sysbox', 'socat', b => { (b.Healthcheck as Record<string, unknown>).test = ['CMD-SHELL', 'id'] }, 'not allowed: Healthcheck.test'],
  ]
  it("another sandbox's network, where it could stand in for one of its containers", async () => {
    const two = fakeHost({ isSandboxProject: async p => p === SANDBOX || p === 'p9m-Y' })
    expect(await refusal(of('sysbox', 'frps', b => { b.NetworkingConfig.EndpointsConfig['p9m-Y_default'] = { Aliases: ['p9m-Y-frps'] } }), two)).toBe('network: NetworkingConfig.EndpointsConfig.p9m-Y_default')
    expect(await refusal(of('sysbox', 'frps', b => { b.HostConfig.NetworkMode = 'p9m-Y_default' }), two)).toBe('network: HostConfig.NetworkMode')
    expect(await refusal(of('sysbox', 'frps', () => {}), two)).toBe('passed')
  })
  it('an object where Docker takes a value or a list is refused, wherever it is', async () => {
    const bad = { a: 1 }
    for (const field of ['Cmd', 'Entrypoint', 'Env', 'Image', 'User', 'Shell', 'StopSignal', 'ArgsEscaped']) expect(await refusal(of('sysbox', 'sandbox', b => { b[field] = bad })), field).not.toBe('passed')
    for (const field of ['Memory', 'PidsLimit', 'Dns', 'DnsOptions', 'ExtraHosts', 'CapDrop', 'Init', 'BlkioWeight', 'ConsoleSize']) expect(await refusal(of('sysbox', 'sandbox', b => { b.HostConfig[field] = bad })), field).toBe(`shape: HostConfig.${field}`)
    expect(await refusal(of('sysbox', 'sandbox', b => { b.HostConfig.Ulimits = [{ Name: 'nofile', Soft: 1, Hard: 2, hard: 3 }] }))).toBe('not allowed: HostConfig.Ulimits[0].hard')
    expect(await refusal(of('sysbox', 'sandbox', b => { b.HostConfig.RestartPolicy = { Name: 'no', name: 'always' } }))).toBe('not allowed: HostConfig.RestartPolicy.name')
    expect(await refusal(of('sysbox', 'sandbox', b => { b.HostConfig.LogConfig = { Type: 'json-file', Config: { a: bad } } }))).toBe('shape: HostConfig.LogConfig.Config.a')
    expect(await refusal(of('sysbox', 'sandbox', b => { b.HostConfig.Tmpfs = { '/x': bad } }))).toBe('shape: HostConfig.Tmpfs./x')
    expect(await refusal(of('sysbox', 'sandbox', b => { b.ExposedPorts = { '80/tcp': bad } }))).toBe('shape: ExposedPorts')
    expect(await refusal(of('sysbox', 'sandbox', b => { b.HostConfig.Mounts = [{ Type: 'tmpfs', Target: '/x', TmpfsOptions: { SizeBytes: 1, Mode: 1, Options: [['exec']] } }] }))).toBe('not allowed: HostConfig.Mounts[0].TmpfsOptions.Options')
  })
  it.each(cases)('%s', async (_, rt, service, change, expected) => { expect(await refusal(of(rt, service, change))).toBe(expected) })

  describe.each(RUNTIME_NAMES)('frps and socat of %s run as their own user, with no capability', rt => {
    const services = [['frps', '10004:10001', '10005:10005'], ['socat', '10005:10005', '10004:10001']] as const
    it.each(services)('%s as %s: another user, and root, is refused', async (service, own, others) => {
      expect(of(rt, service, () => {}).User).toBe(own)
      const [uid, gid] = own.split(':')
      for (const user of [undefined, null, '', '0', '0:0', 'root', 'root:root', `0:${gid}`, `${uid}:0`, uid, `${uid}:1`, others, '1000:1000', ` ${own}`, [own]]) {
        expect(await refusal(of(rt, service, b => { if (user === undefined) delete b.User; else b.User = user })), String(user)).toMatch(/^(shape|frps and socat run as .*): User$/)
      }
    })
    it.each(services)('%s with a capability, or a way to one: refused', async service => {
      for (const drop of [undefined, null, [], ['NET_RAW'], ['ALL', 'NET_RAW']]) expect(await refusal(of(rt, service, b => { b.HostConfig.CapDrop = drop })), String(drop)).toBe(`${RIGHTS_RULE}: HostConfig.CapDrop`)
      for (const opt of [undefined, null, [], ['no-new-privileges:false'], ['no-new-privileges:true', 'seccomp=unconfined']]) {
        expect(await refusal(of(rt, service, b => { b.HostConfig.SecurityOpt = opt })), String(opt)).toMatch(/: HostConfig\.SecurityOpt(\[\d\])?$/)
      }
      for (const change of [{ CapAdd: ['NET_ADMIN'] }, { CapAdd: ['NET_BIND_SERVICE'] }, { Privileged: true }]) expect(await refusal(of(rt, service, b => { Object.assign(b.HostConfig, change) })), JSON.stringify(change)).not.toBe('passed')
    })
  })

  it('an empty command list is none', async () => {
    expect(await refusal(of('sysbox', 'sandbox', b => { b.Cmd = []; b.Entrypoint = [] }))).toBe('passed')
  })
})

describe("an image's OCI runtime", () => {
  const files = servicesIn(`docker_compose:
  services:
    sandbox:
      # runtime: kata
      runtime: sysbox-runc
      image: registry.example.com/team/box:7
      labels:
        runtime: x
    frps:
      image: ghcr.io/fatedier/frps:v0.62.1
`)
  it('is read from the runtime files: the line beside the image', () => {
    expect(files).toEqual([{ service: 'sandbox', image: 'registry.example.com/team/box:7', runtime: 'sysbox-runc' }, { service: 'frps', image: 'ghcr.io/fatedier/frps:v0.62.1', runtime: 'runc' }])
    expect(servicesIn(fs.readFileSync('runtimes/kata.yaml', 'utf8')).map(s => [s.service, s.runtime])).toEqual([['sandbox', 'kata'], ['dns', 'runc'], ['frps', 'runc'], ['socat', 'runc']])
  })
  it("a runtime of the admin's own, another version of its image too", () => {
    expect(runtimesOf('registry.example.com/team/box:7', files)).toEqual(['sysbox-runc'])
    expect(runtimesOf('registry.example.com/team/box:6', files)).toEqual(['sysbox-runc'])
  })
  it("by the tag's ending when no file names it; never runc for one that says nothing", () => {
    expect(runtimesOf('csakaszamok/foxglove:0.11.0-sysbox', [])).toEqual(['sysbox-runc'])
    expect(runtimesOf('ghcr.io/csakaszamok/foxglove:0.12.0-qemu', [])).toEqual(['runc'])
    expect(runtimesOf('ghcr.io/csakaszamok/foxglove:0.17.0-gvisor', [])).toEqual(['gvisor'])
    for (const image of ['csakaszamok/foxglove:0.9.1', 'box:1.0-toString', `ghcr.io/csakaszamok/foxglove@sha256:${'a'.repeat(64)}`]) expect(runtimesOf(image, []), image).toEqual(['sysbox-runc', 'kata'])
  })
})
