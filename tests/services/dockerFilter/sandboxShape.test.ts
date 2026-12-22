import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { checkCreate, Refused, type Host } from '../../../services/dockerFilter/p9mRules'
import { servicesIn } from '../../../services/dockerFilter/images'
import { COMMAND_RULE, ENV_RULE, IMAGE_RULE, MOUNT_RULE, RUNTIME_RULE, runtimesOf, SERVICE_RULE } from '../../../services/dockerFilter/sandboxShape'
import { fakeHost, SANDBOX } from '../../helpers/filterHost'
import { createBodies, type CreateBody } from '../../helpers/composeBodies'
import { newCompose, oldCompose, RUNTIME_NAMES } from '../../helpers/sandboxCompose'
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
  it('its resources, sleep settings and host folders changed', async () => {
    let text = withLimits(plain, { cpus: 1.5, memory: 2 * 1024 ** 3 } as Parameters<typeof withLimits>[1])
    if (rt === 'qemu') text = withDiskLimit(text, 40 * 1024 ** 3)
    for (const idle_timeout of ['off', '30s', '24h']) await passes(withSleepSettings(text, SANDBOX, { idle_timeout, deep_sleep_after: 'off' }))
    await passes(withMounts(text, [{ host: '/mnt/disk/shared', target: '/mnt/shared', readonly: true }, { host: '/mnt/disk/w', target: '/data', readonly: false }]))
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
  const old = (file: string) => oldCompose(fs.readFileSync(path.join(__dirname, 'fixtures', `runtime-${file}.yaml`), 'utf8'), SANDBOX)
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
    expect(moved).toContain('foxglove:0.15')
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
    ['frps on sysbox', 'sysbox', 'frps', b => { b.HostConfig.Runtime = 'sysbox-runc' }, `${RUNTIME_RULE}: HostConfig.Runtime`],
    ['a sandbox image as frps', 'qemu', 'frps', b => { b.Image = 'ghcr.io/csakaszamok/foxglove:0.15.0-qemu' }, `${IMAGE_RULE}: Image`],
    ["socat's image as the sandbox", 'sysbox', 'sandbox', b => { b.Image = 'ghcr.io/csakaszamok/socat:1.8.1.3' }, `${IMAGE_RULE}: Image`],
    ['a service no runtime has', 'sysbox', 'socat', b => { b.Labels['com.docker.compose.service'] = 'other' }, `${SERVICE_RULE}: Labels.com.docker.compose.service`],
    ['no service', 'sysbox', 'socat', b => { delete b.Labels['com.docker.compose.service'] }, `${SERVICE_RULE}: Labels.com.docker.compose.service`],
    ['the service of another kind of object', 'sysbox', 'socat', b => { b.Labels['com.docker.compose.service'] = 'constructor' }, `${SERVICE_RULE}: Labels.com.docker.compose.service`],

    ['a command for the sandbox', 'sysbox', 'sandbox', b => { b.Cmd = ['sh'] }, `${COMMAND_RULE}: Cmd`],
    ['an entrypoint for the sandbox', 'qemu', 'sandbox', b => { b.Entrypoint = ['sh'] }, `${COMMAND_RULE}: Entrypoint`],
    ['a user', 'sysbox', 'sandbox', b => { b.User = '1000' }, `${COMMAND_RULE}: User`],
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
    ['one more folder in frps', 'sysbox', 'frps', b => { (b.HostConfig.Binds as string[]).push(`${SANDBOX}_x:/x`) }, `${MOUNT_RULE}: HostConfig.Binds[1]`],
    ['a tmpfs in frps', 'sysbox', 'frps', b => { b.HostConfig.Tmpfs = { '/usr': '' } }, `${MOUNT_RULE}: HostConfig.Tmpfs`],
    ['a volume over the program that starts the VM', 'qemu', 'sandbox', b => { (b.HostConfig.Binds as string[]).unshift(`${SANDBOX}_x:/usr/local/bin`) }, `${MOUNT_RULE}: HostConfig.Binds[0]`],
    ['the same, spelled through the VM\'s folder', 'qemu', 'sandbox', b => { b.HostConfig.Mounts = [{ Type: 'volume', Source: `${SANDBOX}_x`, Target: '/vm/rootfs/../../usr/local/bin' }] }, `${MOUNT_RULE}: HostConfig.Mounts[0]`],
    ['an anonymous volume there', 'qemu', 'sandbox', b => { b.Volumes = { '/usr': {} } }, `${MOUNT_RULE}: Volumes`],
    ['a library loaded into the program that starts the VM', 'qemu', 'sandbox', b => { (b.Env as string[]).push('LD_PRELOAD=/vm/rootfs/root/x.so') }, `${ENV_RULE}: Env`],
    ["another place for socat's programs", 'sysbox', 'socat', b => { (b.Env as string[]).push('PATH=/x') }, `${ENV_RULE}: Env`],
  ]
  it.each(cases)('%s', async (_, rt, service, change, expected) => { expect(await refusal(of(rt, service, change))).toBe(expected) })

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
    for (const image of ['csakaszamok/foxglove:0.9.1', 'box:1.0-toString', `ghcr.io/csakaszamok/foxglove@sha256:${'a'.repeat(64)}`]) expect(runtimesOf(image, []), image).toEqual(['sysbox-runc', 'kata'])
  })
})
