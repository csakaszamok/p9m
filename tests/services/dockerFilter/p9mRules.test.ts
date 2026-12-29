import { describe, it, expect, vi } from 'vitest'
import { hostRootVolume } from '../../../services/dockerFilter/volumeNames'
import fs from 'node:fs'
import path from 'node:path'
import yaml from 'js-yaml'
import {
  checkCreate, TRAEFIK_NET, checkExec, checkRegistryExec, checkGatewayExec, checkUpdate, checkVolumeCreate, checkNetworkCreate, checkNetworkJoin, routeOf, mayExec, mayAttach, mayRename, mayCreateAs, mayConnect, takesGatewayCommands,
  containerIsOurs, volumeIsOurs, networkIsOurs, inOwnStack, hostPath, parseBind, inPool, Refused, RESTIC_IMAGE, REGISTRY_GC, EGRESS_NETWORK, STACK_NAMES, OWN_FOLDER_RULE, OLD_BIND_RULE, type Host, type Labels, ROOT_RULE,
} from '../../../services/dockerFilter/p9mRules'
import { MODE_RULE } from '../../../services/dockerFilter/subpaths'
import { createBodies, notRoot } from '../../helpers/composeBodies'
import { fileOf } from '../../../services/composeFiles'
import { newCompose } from '../../helpers/sandboxCompose'
import { SUBPATH_RULE } from '../../../services/dockerFilter/subpaths'
import { RIGHTS_RULE } from '../../../services/dockerFilter/sandboxShape'
import { fakeHost, OWN_IMAGE, PROFILE, SANDBOX, SANDBOX_LABELS } from '../../helpers/filterHost'
import { sysAdminProfile } from '../../../services/dockerFilter/p9mHost'
import { EGRESS_IMAGE } from '../../../services/egress/image'
import { GATEWAY_SERVICE } from '../../../services/egress/envoyFile'
import { loadRuntime } from '../../../services/runtimeLoader'
import { RESTIC_IMAGE as RESTIC_IMAGE_USED, restic } from '../../../services/backup/restic'
import { baseStreamCommand, helperCommand, helperUser, emptyScript, DROP_DEVICES, RESTIC_COMMANDS, RESTIC_ENV_REFUSED, SYS_ADMIN_PROFILE } from '../../../services/helperCommands'
// @ts-expect-error a plain .mjs script
import { packArgs } from '../../../scripts/clone-sandbox.mjs'

const WITH_PROFILE = [`seccomp=${PROFILE}`]
/** The path Docker Desktop reports for gVisor: in the volume of p9m-gvisor */
const DESKTOP_RUNSC = '/var/lib/docker/volumes/p9m_gvisor/_data/20261224.0/runsc'

/** The image goes with the OCI runtime (sandboxShape.ts) */
const KIND: Record<string, string> = { kata: 'kata', gvisor: 'gvisor', runc: 'qemu', '': 'qemu' }
const sandbox = (hostConfig: Record<string, unknown> = {}, more: Record<string, unknown> = {}) =>
  ({ Image: `ghcr.io/csakaszamok/foxglove:0.13.3-${KIND[String(hostConfig.Runtime ?? 'sysbox-runc')] ?? 'sysbox'}`, Labels: SANDBOX_LABELS, HostConfig: { Runtime: 'sysbox-runc', ...hostConfig }, ...more })
/** The containers beside a sandbox as compose asks for them, without their networks and mounts */
const made = createBodies(newCompose('kata', SANDBOX), SANDBOX)
const beside = (service: 'frps' | 'socat' | 'dns', hostConfig: Record<string, unknown> = {}, more: Record<string, unknown> = {}) => {
  const { Image, Labels, Cmd, Entrypoint, Healthcheck, Env } = made[service]
  return { ...notRoot(service, { Image, Labels, Cmd, Entrypoint, Env, ...(Healthcheck ? { Healthcheck } : {}), HostConfig: hostConfig }), ...more }
}
const helper = (kind: string, hostConfig: Record<string, unknown> = {}, more: Record<string, unknown> = {}) =>
  ({ Image: ['disk-free', 'disk-usage', 'kvm-probe', 'export-sparse'].includes(kind) ? OWN_IMAGE : kind === 'system-base' ? `ghcr.io/csakaszamok/foxglove@sha256:${'a'.repeat(64)}` : 'ghcr.io/csakaszamok/alpine:3.22',
    Labels: { 'p9m.helper': kind }, User: helperUser(kind), HostConfig: hostConfig, ...more })
/** A command as the create body has it */
const runs = ({ entrypoint, cmd }: { entrypoint: string[] | null; cmd: string[] }) => ({ Entrypoint: entrypoint, Cmd: cmd })
const SNAPSHOTS = { Entrypoint: null, Cmd: ['snapshots', '--json'] }
const CLONE_PACK = { Entrypoint: null, Cmd: (packArgs('v', []) as string[]).slice((packArgs('v', []) as string[]).indexOf('debian:13-slim') + 1) }

async function refusal(run: Promise<unknown>): Promise<string> {
  try { await run } catch (err) { if (err instanceof Refused) return `${err.rule}: ${err.field}`; throw err }
  return 'passed'
}

// ---------------------------------------------------------------------------------------------------------------------
// What CI recorded Purgatorium, compose and the docker CLI asking (fixtures/recorded.txt: Sysbox, Kata and QEMU e2e).
// export-sparse, and export without a log, came later: what the docker CLI sent to a stand-in for Docker, for exportVolume's commands
// ---------------------------------------------------------------------------------------------------------------------

type Recorded = { kind: 'call' | 'upgrade' | 'body'; method: string; path: string; query: string[]; body?: Record<string, unknown> }
function recorded(): Recorded[] {
  const out: Recorded[] = []
  for (const line of fs.readFileSync(path.join(__dirname, 'fixtures', 'recorded.txt'), 'utf8').split(/\r?\n/)) {
    const call = /^rec(-upgrade)? (\S+) (\S+) q=(\S*)/.exec(line)
    if (call) out.push({ kind: call[1] ? 'upgrade' : 'call', method: call[2], path: call[3], query: [...new Set(call[4].split(',').filter(Boolean))] })
    const body = /^rec-body (\S+) (\S+) (\{.*)$/.exec(line)
    if (body) out.push({ kind: 'body', method: body[1], path: body[2], query: [], body: JSON.parse(body[3]) as Record<string, unknown> })
  }
  return out
}

/**
 * The recording holds environment variables as names only, and a sandbox's commands as their number of words: values are
 * put in, and for a masked folder name. It was made before the helpers with SYS_ADMIN had a seccomp profile, which the
 * executor sends since: put in too. And before the sandbox's folder and a host folder were subpaths of volumes: the
 * helpers' mounts of those are as they are made now. And before a helper that needs root said so. Everything else, a helper's command above all, is as it was recorded.
 */
function restored(recorded: Record<string, unknown>): Record<string, unknown> {
  // A base being made: the recording masks its random name
  const body = JSON.parse(JSON.stringify(recorded).replaceAll('/.tmp-HEX', '/.tmp-0123456789ab')) as Record<string, unknown>
  // Its labels' values too: those Traefik and Sablier read, as the runtimes have them now
  const labelled = body.Labels as Labels | undefined
  const now = made[labelled?.['com.docker.compose.service'] ?? '']?.Labels ?? { 'sablier.enable': 'true', 'sablier.group': SANDBOX }
  for (const key of Object.keys(labelled ?? {})) if (/^(traefik|sablier)/.test(key)) labelled![key] = now[key]
  const remote = !JSON.stringify([body.HostConfig ?? null]).includes('"/repo"')
  const value = (name: string) => (name === 'RESTIC_REPOSITORY' ? (remote ? 's3:s3.example.com/bucket' : '/repo') : GATEWAY_VALUES.includes(name) ? '10.213.0.2' : name === 'FRPS_API_AUTH' ? `p9m:${'0a'.repeat(16)}` : 'x')
  const env = Array.isArray(body.Env) ? (body.Env as string[]).map(name => `${name}=${value(name)}`) : body.Env
  // By service: what the runtimes give it now (only their number was recorded)
  const its = made[(body.Labels as Labels | undefined)?.['com.docker.compose.service'] ?? '']
  const words = (v: unknown, field: 'Cmd' | 'Entrypoint' | 'Test') => {
    if (typeof v !== 'string' || !/^\[\d+\]$/.test(v)) return v
    const own = its && (field === 'Test' ? (its.Healthcheck as { Test: string[] } | undefined)?.Test : its[field] as string[] | null)
    if (!own) return ['x']
    expect(`[${own.length}]`, `${field} of ${body.Image as string}`).toBe(v)
    return own
  }
  const check = body.Healthcheck as { Test?: unknown } | undefined
  const hc = body.HostConfig as { CapAdd?: string[] | null } | undefined
  const mounts = (body.HostConfig as { Mounts?: Record<string, unknown>[] } | undefined)?.Mounts
  for (const [i, m] of (mounts ?? []).entries()) {
    const now = m.Target === '/data/_config' ? ['p9m_sandboxes', String(m.Source).replace('/srv/p9m/opt/sandboxes/', '')]
      : m.Target === '/m' ? [hostRootVolume('p9m', '/mnt/disk'), 'x'] : null
    if (now) mounts![i] = { Type: 'volume', Source: now[0], Target: m.Target, ReadOnly: true, VolumeOptions: { NoCopy: true, Subpath: now[1] } }
  }
  // The look at a host folder read its options only
  if (labelled?.['p9m.helper'] === 'mount-options') body.Cmd = helperCommand('mount-options').cmd
  const sysAdmin = ['restic', 'clone'].includes((body.Labels as Labels | undefined)?.['p9m.helper'] ?? '') && !!hc?.CapAdd?.length
  return {
    ...body, ...(helperUser(labelled?.['p9m.helper'] ?? '') ? { User: '0:0' } : {}), ...(sysAdmin ? { HostConfig: { ...hc, SecurityOpt: WITH_PROFILE } } : {}), ...(body.Env === undefined ? {} : { Env: env }), ...(body.Cmd === undefined ? {} : { Cmd: words(body.Cmd, 'Cmd') }),
    ...(body.Entrypoint === undefined ? {} : { Entrypoint: words(body.Entrypoint, 'Entrypoint') }), ...(check ? { Healthcheck: { ...check, Test: words(check.Test, 'Test') } } : {}),
  }
}
const GATEWAY_VALUES = ['OUT_IP', 'OUT_VIA', 'SB_IP', 'VIP']

const unset = (v: unknown) => v === null || v === undefined || v === '' || v === 0 || v === false || (Array.isArray(v) && !v.length) || (typeof v === 'object' && !Array.isArray(v) && !Object.keys(v as object).length)

/** Without what is unset, at any depth: the filter leaves those out, and Docker reads them the same. */
function pruned(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(pruned)
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, pruned(x)]).filter(([, x]) => !unset(x)))
  return v
}

describe('p9m rules: what CI recorded passes', () => {
  const all = recorded()

  it('the recording is there', () => {
    expect(all.filter(r => r.kind === 'body' && r.path === '/containers/create').length).toBeGreaterThan(90)
    expect(all.filter(r => r.kind === 'call').length).toBeGreaterThan(30)
  })

  it('not in the recording: a kill (docker run sends one when it is ended early), a network\'s connect (compose on Docker Engine 24) and disconnect', () => {
    const names = all.map(r => r.path)
    for (const p of ['/containers/{id}/kill', '/networks/{id}/connect', '/networks/{id}/disconnect']) expect(names).not.toContain(p)
  })

  it('every helper kind is in it', () => {
    const kinds = new Set(all.filter(r => r.kind === 'body').map(r => (r.body!.Labels as Labels | undefined)?.['p9m.helper']).filter(Boolean))
    expect([...kinds].sort()).toEqual(['clone', 'disk-free', 'disk-usage', 'export', 'export-sparse', 'kata-version', 'kvm-probe', 'mount-options', 'nudge', 'restic', 'subid', 'sysbox-version', 'system-base'])
  })

  it('every recorded call is a known one, with its query', () => {
    for (const r of all.filter(x => x.kind !== 'body')) {
      const url = r.path.replace('{id}', 'abc123').replace('{ref}', 'ghcr.io/x/y:1') + (r.query.length ? `?${r.query.map(q => `${q}=1`).join('&')}` : '')
      const found = routeOf(r.method, `/v1.54${url}`)
      expect(found.route.name, url).toBeTruthy()
      if (r.kind === 'upgrade') expect(found.route.upgrade, url).toBe(true)
    }
  })

  /** A sandbox's own files as compose sends them since 0.26: the recording has them as the binds of 0.25 */
  const withSubpathMounts = (body: Record<string, unknown>): Record<string, unknown> | null => {
    const own = '/srv/p9m/opt/sandboxes/', hc = (body.HostConfig ?? {}) as Record<string, unknown>
    const binds = (hc.Binds ?? []) as string[], theirs = binds.filter(b => b.startsWith(own))
    if (!(body.Labels as Labels | undefined)?.['com.docker.compose.project'] || !theirs.length) return null
    const mounts = theirs.map(b => {
      const [source, Target, mode] = b.slice(own.length).split(':')
      return { Type: 'volume', Source: 'p9m_sandboxes', Target, ...(mode === 'ro' ? { ReadOnly: true } : {}), VolumeOptions: { NoCopy: true, Subpath: source } }
    })
    return { ...body, HostConfig: { ...hc, Binds: binds.filter(b => !b.startsWith(own)), Mounts: [...(hc.Mounts ?? []) as unknown[], ...mounts] } }
  }

  it('every recorded container passes, and loses nothing that was set; one of a sandbox with its files as subpaths, not as binds', async () => {
    // Recorded with a root in Docker's folder, which is refused since (ownFolders.test.ts)
    const host = fakeHost({ mountRoots: ['/var/lib/docker', '/mnt/disk'] })
    let older = 0, rootBefore = 0
    for (const r of all.filter(x => x.kind === 'body' && x.path === '/containers/create')) {
      const asRecorded = restored(r.body!), service = (asRecorded.Labels as Labels | undefined)?.['com.docker.compose.service']
      // frps and socat had no user before 0.27
      const recorded = notRoot(service, asRecorded), now = withSubpathMounts(recorded), body = now ?? recorded
      if (recorded !== asRecorded) { rootBefore++; expect(await refusal(checkCreate(withSubpathMounts(asRecorded) ?? asRecorded, host))).toBe(`${RIGHTS_RULE}: User`) }
      if (now) expect(await refusal(checkCreate(recorded, host))).toMatch(/^(a path of the host instead of a subpath.*|not allowed): HostConfig\.Binds/)
      // System folders in opt/sandboxes, as before 0.26
      if (/\/\.Bases\/|\/system\/[a-z]+\/upper/.test(JSON.stringify(body))) { older++; expect(await refusal(checkCreate(body, host))).toMatch(/^bind: /); continue }
      const kept = await checkCreate(body, host)
      const hc = (body.HostConfig ?? {}) as Record<string, unknown>, keptHc = (kept.HostConfig ?? {}) as Record<string, unknown>
      for (const [key, sent] of Object.entries(hc)) {
        if (unset(sent)) continue
        if (unset(pruned(sent))) continue
        // The CLI's [0, 0] without a terminal: left out of the egress gateway's create, as nothing
        if (key === 'ConsoleSize' && (sent as number[]).every(n => n === 0) && keptHc[key] === undefined) continue
        expect(pruned(keptHc[key]), `HostConfig.${key} of ${String(body.Image)}`).toEqual(pruned(sent))
      }
      // Kata's unmasked /proc and /sys stay unmasked
      if (hc.Runtime === 'kata') { expect(keptHc.MaskedPaths).toEqual([]); expect(keptHc.ReadonlyPaths).toEqual([]) }
      for (const [key, sent] of Object.entries(body)) {
        if (unset(sent) || key === 'HostConfig' || key === 'NetworkingConfig') continue
        expect(pruned(kept[key]), `${key} of ${String(body.Image)}`).toEqual(pruned(sent))
      }
      const sentNets = Object.keys((body.NetworkingConfig as { EndpointsConfig?: object } | undefined)?.EndpointsConfig ?? {})
      const keptNets = Object.keys((kept.NetworkingConfig as { EndpointsConfig?: object } | undefined)?.EndpointsConfig ?? {})
      expect(keptNets).toEqual(sentNets)
    }
    expect(older).toBeGreaterThan(0)
    expect(rootBefore).toBeGreaterThan(0)
  })

  it('every recorded volume, network and exec passes', async () => {
    const host = fakeHost()
    for (const r of all.filter(x => x.kind === 'body' && x.path !== '/containers/create')) {
      const body = restored(r.body!)
      if (r.path === '/volumes/create' && JSON.stringify(body).includes('/.Bases/')) expect(await refusal(checkVolumeCreate(body, host))).toBe('overlay: DriverOpts.o')
      else if (r.path === '/volumes/create') await checkVolumeCreate(body, host)
      else if (r.path === '/networks/create') {
        const ipam = body.IPAM as { Config?: { Subnet?: string; IPRange?: string }[] } | null
        for (const c of ipam?.Config ?? []) { c.Subnet = '10.213.0.16/28'; c.IPRange = '10.213.0.16/28' }
        await checkNetworkCreate(body, host)
      } else if (r.path === '/containers/{id}/exec') {
        // Recorded in words: an exec outside a sandbox, and those are all the egress gateway's
        if (Array.isArray(r.body!.Cmd)) await checkGatewayExec(body)
        else await checkExec(body)
      }
      else throw new Error(`a recorded body the test does not know: ${r.path}`)
    }
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// The ways out
// ---------------------------------------------------------------------------------------------------------------------

describe('p9m rules: a container that reaches the host is refused', () => {
  const host = fakeHost()
  const cases: [string, unknown, string][] = [
    ['privileged', sandbox({ Privileged: true }), 'not allowed: HostConfig.Privileged'],
    ['the host\'s processes', sandbox({ PidMode: 'host' }), 'not allowed: HostConfig.PidMode'],
    ['the host\'s network', sandbox({ NetworkMode: 'host' }), 'network: HostConfig.NetworkMode'],
    ['another container\'s network', sandbox({ NetworkMode: 'container:traefik' }), 'network: HostConfig.NetworkMode'],
    ['a foreign network', sandbox({ NetworkMode: 'nextcloud_default' }), 'network: HostConfig.NetworkMode'],
    ['the host\'s ipc', sandbox({ IpcMode: 'host' }), 'value: HostConfig.IpcMode'],
    ['the host\'s user namespace', sandbox({ UsernsMode: 'host' }), 'not allowed: HostConfig.UsernsMode'],
    ['the host\'s cgroup namespace', sandbox({ CgroupnsMode: 'host' }), 'value: HostConfig.CgroupnsMode'],
    ['a published port', sandbox({ PortBindings: { '22/tcp': [{ HostPort: '22' }] } }), 'not allowed: HostConfig.PortBindings'],
    ['every port published', sandbox({ PublishAllPorts: true }), 'not allowed: HostConfig.PublishAllPorts'],
    ['a device', sandbox({ Devices: [{ PathOnHost: '/dev/sda', PathInContainer: '/dev/sda', CgroupPermissions: 'rwm' }] }), 'value: HostConfig.Devices[0].PathOnHost'],
    ['kvm under another name', sandbox({ Devices: [{ PathOnHost: '/dev/mem', PathInContainer: '/dev/kvm', CgroupPermissions: 'rwm' }] }), 'value: HostConfig.Devices[0].PathOnHost'],
    ['a GPU request', sandbox({ DeviceRequests: [{ Count: -1 }] }), 'not allowed: HostConfig.DeviceRequests'],
    ['a capability', sandbox({ CapAdd: ['SYS_ADMIN'] }), 'capability: HostConfig.CapAdd'],
    ['every capability without Kata', sandbox({ CapAdd: ['ALL'] }), 'capability: HostConfig.CapAdd'],
    ['SYS_ADMIN on a helper that is not a backup', helper('probe', { CapAdd: ['CAP_SYS_ADMIN'] }), 'capability: HostConfig.CapAdd'],
    ['SYS_ADMIN on a backup helper with another image', helper('restic', { CapAdd: ['SYS_ADMIN'] }), 'capability: HostConfig.CapAdd'],
    ['another capability on the backup helper', { ...helper('restic', { CapAdd: ['SYS_ADMIN', 'SYS_MODULE'] }), Image: RESTIC_IMAGE }, 'capability: HostConfig.CapAdd'],
    ['seccomp off without Kata', sandbox({ SecurityOpt: ['seccomp=unconfined'] }), 'security option: HostConfig.SecurityOpt'],
    ['apparmor off without Kata', sandbox({ SecurityOpt: ['apparmor=unconfined'] }), 'security option: HostConfig.SecurityOpt'],
    ['SELinux labels off', sandbox({ SecurityOpt: ['label=disable'] }), 'security option: HostConfig.SecurityOpt'],
    ['/proc and /sys unmasked without Kata', sandbox({ MaskedPaths: [] }), 'system paths: HostConfig.MaskedPaths'],
    ['/proc and /sys writable without Kata', sandbox({ ReadonlyPaths: [] }), 'system paths: HostConfig.ReadonlyPaths'],
    ['every device allowed without Kata', sandbox({ DeviceCgroupRules: ['a *:* rwm'] }), 'device: HostConfig.DeviceCgroupRules'],
    ['an unknown runtime', sandbox({ Runtime: 'io.containerd.runsc.v1' }), 'value: HostConfig.Runtime'],
    ['a kernel setting', sandbox({ Sysctls: { 'kernel.core_pattern': '|/x' } }), 'sysctl: HostConfig.Sysctls.kernel.core_pattern'],
    ['another container\'s volumes', sandbox({ VolumesFrom: ['traefik'] }), 'not allowed: HostConfig.VolumesFrom'],
    ['a volume driver', sandbox({ VolumeDriver: 'x' }), 'not allowed: HostConfig.VolumeDriver'],
    ['a cgroup parent', sandbox({ CgroupParent: '/' }), 'not allowed: HostConfig.CgroupParent'],
    ['a storage option', sandbox({ StorageOpt: { size: '1T' } }), 'not allowed: HostConfig.StorageOpt'],
    ['annotations (they can change Kata\'s hypervisor)', sandbox({ Annotations: { 'io.katacontainers.config.hypervisor.path': '/x' } }), 'not allowed: HostConfig.Annotations'],
    ['a log driver that writes elsewhere', sandbox({ LogConfig: { Type: 'syslog', Config: { 'syslog-address': 'unixgram:///dev/log' } } }), 'value: HostConfig.LogConfig.Type'],
    ['never killed for memory', sandbox({ OomScoreAdj: -1000 }), 'value: HostConfig.OomScoreAdj'],
    ['a field nobody listed', sandbox({ SomethingNew: 'x' }), 'not allowed: HostConfig.SomethingNew'],
    ['a list nobody listed, with something in it', sandbox({ SomethingNew: ['x'] }), 'not allowed: HostConfig.SomethingNew'],
    ['a top-level field nobody listed', sandbox({}, { SomethingNew: { a: 1 } }), 'not allowed: SomethingNew'],
    ['HostConfig in lower case (Docker reads it as HostConfig)', sandbox({}, { hostconfig: { Privileged: true } }), 'not allowed: hostconfig'],
    ['Privileged in lower case', sandbox({ privileged: true }), 'not allowed: HostConfig.privileged'],

    ['a bind of /', sandbox({ Binds: ['/:/host'] }), 'bind: HostConfig.Binds[0]'],
    ['a bind of the Docker socket', sandbox({ Binds: ['/var/run/docker.sock:/var/run/docker.sock'] }), 'bind: HostConfig.Binds[0]'],
    ['the Docker socket under a mount root', sandbox({ Binds: ['/mnt/disk/docker.sock:/s'] }), 'bind: HostConfig.Binds[0]'],
    ['a bind of /etc', sandbox({ Binds: ['/etc:/e:ro'] }), 'bind: HostConfig.Binds[0]'],
    ['out of the sandboxes folder with ..', sandbox({ Binds: ['/srv/p9m/opt/sandboxes/../../../etc:/e'] }), 'bind: HostConfig.Binds[0]'],
    ['the sandboxes folder itself', sandbox({ Binds: ['/srv/p9m/opt/sandboxes:/all'] }), 'bind: HostConfig.Binds[0]'],
    ['a folder that only starts like the sandboxes folder', sandbox({ Binds: ['/srv/p9m/opt/sandboxes2/x:/x'] }), 'bind: HostConfig.Binds[0]'],
    ['one of its own files, by its path', sandbox({ Binds: ['/srv/p9m/opt/sandboxes/admin/p9m-X/link:/x'] }), `${OLD_BIND_RULE}: HostConfig.Binds[0]`],
    ['a relabelling bind', sandbox({ Binds: ['/srv/p9m/opt/sandboxes/admin/p9m-X/inner:/inner:Z'] }), 'bind: HostConfig.Binds[0]'],
    ['a shared-propagation bind', sandbox({ Binds: ['/srv/p9m/opt/sandboxes/admin/p9m-X/inner:/inner:rshared'] }), 'bind: HostConfig.Binds[0]'],
    ['the runtime\'s binary, writable', helper('probe', { Binds: ['/usr/bin/sysbox-runc:/sysbox-runc'] }), 'bind: HostConfig.Binds[0]'],
    ['another host binary as "the runtime"', helper('probe', { Binds: ['/usr/bin/sudo:/sysbox-runc:ro'] }), 'bind: HostConfig.Binds[0]'],
    ['the host\'s /etc/subuid, writable', helper('subid', { Mounts: [{ Type: 'bind', Source: '/etc/subuid', Target: '/subuid' }] }), 'bind: HostConfig.Mounts[0].Source'],
    ['the host\'s /etc/subuid, to another helper', helper('probe', { Mounts: [{ Type: 'bind', Source: '/etc/subuid', Target: '/subuid', ReadOnly: true }] }), 'bind: HostConfig.Mounts[0].Source'],
    ['the host\'s /etc/subuid, to the subid helper on another image', helper('subid', { Mounts: [{ Type: 'bind', Source: '/etc/subuid', Target: '/subuid', ReadOnly: true }] }, { ...runs(helperCommand('subid')), Image: 'debian:13-slim' }), 'image: Image'],
    ['the host\'s /etc/subgid, to a sandbox', sandbox({ Binds: ['/etc/subgid:/subgid:ro'] }), 'bind: HostConfig.Binds[0]'],
    ['the host\'s /etc/shadow, read-only', helper('subid', { Mounts: [{ Type: 'bind', Source: '/etc/shadow', Target: '/subuid', ReadOnly: true }] }), 'bind: HostConfig.Mounts[0].Source'],
    ['the backup keys, writable', helper('restic', { Mounts: [{ Type: 'bind', Source: '/srv/p9m/backup/ssh', Target: '/root/.ssh' }] }), 'bind: HostConfig.Mounts[0].Source'],
    ['a foreign volume', sandbox({ Binds: ['nextcloud_data:/data'] }), 'volume: HostConfig.Binds[0]'],
    ['a volume of Purgatorium\'s own stack', sandbox({ Binds: ['p9m_registry_data:/data'] }), 'volume: HostConfig.Binds[0]'],
    ['a volume Docker would make on the way', sandbox({ Binds: ['new_volume:/data'] }), 'volume: HostConfig.Binds[0]'],
    ['a foreign volume as a mount', sandbox({ Mounts: [{ Type: 'volume', Source: 'nextcloud_data', Target: '/data' }] }), 'volume: HostConfig.Mounts[0].Source'],
    ['a volume that is a bind of / (driver options)', sandbox({ Mounts: [{ Type: 'volume', Source: `${SANDBOX}_x`, Target: '/m', VolumeOptions: { DriverConfig: { Name: 'local', Options: { type: 'none', o: 'bind', device: '/' } } } }] }), 'not allowed: HostConfig.Mounts[0].VolumeOptions.DriverConfig'],
    ['a mount of /etc', sandbox({ Mounts: [{ Type: 'bind', Source: '/etc', Target: '/e', ReadOnly: true }] }), 'bind: HostConfig.Mounts[0].Source'],
    ['a shared-propagation mount', sandbox({ Mounts: [{ Type: 'bind', Source: '/srv/p9m/opt/sandboxes/admin/p9m-X/inner', Target: '/i', BindOptions: { Propagation: 'rshared' } }] }), 'value: HostConfig.Mounts[0].BindOptions.Propagation'],
    ['a named pipe', sandbox({ Mounts: [{ Type: 'npipe', Source: '//./pipe/docker_engine', Target: '/p' }] }), 'value: HostConfig.Mounts[0].Type'],
    ['an image mount', sandbox({ Mounts: [{ Type: 'image', Source: 'alpine', Target: '/p' }] }), 'value: HostConfig.Mounts[0].Type'],
    ['an anonymous volume with options', sandbox({}, { Volumes: { '/d': { x: 1 } } }), 'shape: Volumes'],

    ['a foreign network to join', sandbox({}, { NetworkingConfig: { EndpointsConfig: { nextcloud_default: {} } } }), 'network: NetworkingConfig.EndpointsConfig.nextcloud_default'],
    ['links on a network', sandbox({}, { NetworkingConfig: { EndpointsConfig: { [`${SANDBOX}_default`]: { Links: ['x:y'] } } } }), `not allowed: NetworkingConfig.EndpointsConfig.${SANDBOX}_default.Links`],
    ['driver options on a network endpoint', sandbox({}, { NetworkingConfig: { EndpointsConfig: { [`${SANDBOX}_default`]: { DriverOpts: { a: 'b' } } } } }), `not allowed: NetworkingConfig.EndpointsConfig.${SANDBOX}_default.DriverOpts`],

    ['no label at all', { Image: 'alpine', HostConfig: {} }, 'shape: Labels'],
    ['labels that are neither a sandbox\'s nor a helper\'s', { Image: 'alpine', Labels: { a: 'b' } }, 'whose: Labels'],
    ['a foreign project\'s name', { Image: 'alpine', Labels: { ...SANDBOX_LABELS, 'com.docker.compose.project': 'nextcloud' } }, 'whose: Labels.com.docker.compose.project'],
    ['Purgatorium\'s own stack (posing as its registry)', { Image: 'alpine', Labels: { ...SANDBOX_LABELS, 'com.docker.compose.project': 'p9m', 'com.docker.compose.service': 'registry' } }, 'whose: Labels.com.docker.compose.project'],
    ['a helper that also names the own stack', { Image: 'alpine', Labels: { 'p9m.helper': 'probe', 'com.docker.compose.project': 'p9m' } }, 'whose: Labels.com.docker.compose.project'],
    // Only the host's own Docker makes such a container, never a call of Purgatorium's
    ['the host\'s folder as where the project lives', sandbox({}, { Labels: { ...SANDBOX_LABELS, 'com.docker.compose.project.working_dir': `/srv/p9m/opt/sandboxes/admin/${SANDBOX}` } }), 'whose: Labels.com.docker.compose.project'],
    ['a project that does not live in the sandboxes folder', { Image: 'alpine', Labels: { ...SANDBOX_LABELS, 'com.docker.compose.project.working_dir': '/srv/other' } }, 'whose: Labels.com.docker.compose.project'],
    ['not an object', [], 'shape: body'],
  ]
  for (const [name, body, expected] of cases) {
    it(name, async () => { expect(await refusal(checkCreate(body, host))).toBe(expected) })
  }

  it('no bind from the sandboxes folder passes when the host\'s path of it is not known', async () => {
    const unknown = fakeHost({ hostSandboxesDir: async () => null })
    expect(await refusal(checkCreate(sandbox({ Binds: ['/srv/p9m/opt/sandboxes/admin/p9m-X/inner:/inner:ro'] }), unknown))).toBe('bind: HostConfig.Binds[0]')
  })
})

describe('p9m rules: SYS_ADMIN only with the seccomp profile without mount and namespaces', () => {
  const host = fakeHost()
  const SECURITY = 'security option: HostConfig.SecurityOpt'
  const restic = (hostConfig: Record<string, unknown>) => ({ ...helper('restic', { CapAdd: ['SYS_ADMIN'], ...hostConfig }, SNAPSHOTS), Image: RESTIC_IMAGE })
  const clone = (hostConfig: Record<string, unknown>) => ({ ...helper('clone', { CapAdd: ['SYS_ADMIN'], ...hostConfig }, CLONE_PACK), Image: 'debian:13-slim' })
  const changed = (change: (p: { defaultAction: string; syscalls: { names: string[]; action: string }[] }) => void) => {
    const p = JSON.parse(PROFILE)
    change(p)
    return [`seccomp=${JSON.stringify(p)}`]
  }

  it('with it: passes, and Docker gets the filter\'s own copy, whatever the spaces', async () => {
    for (const body of [restic, clone]) {
      for (const text of [PROFILE, JSON.stringify(JSON.parse(PROFILE), null, 1)]) {
        const kept = await checkCreate(body({ SecurityOpt: [`seccomp=${text}`] }), host)
        expect((kept.HostConfig as { SecurityOpt: string[] }).SecurityOpt).toEqual(WITH_PROFILE)
      }
      const more = await checkCreate(body({ SecurityOpt: ['no-new-privileges', ...WITH_PROFILE] }), host)
      expect((more.HostConfig as { SecurityOpt: string[] }).SecurityOpt).toEqual(['no-new-privileges', ...WITH_PROFILE])
    }
  })

  // Two readers may not agree on which of the two counts: never sent on as it came
  it('a key given twice does not reach Docker', async () => {
    const twice = `{"defaultAction":"SCMP_ACT_ALLOW",${PROFILE.replace(/^\s*\{/, '')}`
    const kept = await checkCreate(restic({ SecurityOpt: [`seccomp=${twice}`] }), host)
    expect((kept.HostConfig as { SecurityOpt: string[] }).SecurityOpt).toEqual(WITH_PROFILE)
  })

  it.each<[string, unknown]>([
    ['no security option', undefined],
    ['an empty list', []],
    ['only no-new-privileges', ['no-new-privileges']],
    ['seccomp off', ['seccomp=unconfined']],
    ['Docker\'s own profile', ['seccomp=builtin']],
    ['one more allowed call', changed(p => { p.syscalls[0].names.push('mount') })],
    ['one more rule', changed(p => { p.syscalls.push({ names: ['mount'], action: 'SCMP_ACT_ALLOW' }) })],
    ['another default', changed(p => { p.defaultAction = 'SCMP_ACT_ALLOW' })],
    ['one key more', changed(p => { Object.assign(p, { defaultaction: 'SCMP_ACT_ALLOW' }) })],
    ['the profile, then seccomp off', [...WITH_PROFILE, 'seccomp=unconfined']],
    ['the profile twice', [...WITH_PROFILE, ...WITH_PROFILE]],
    ['the profile, and AppArmor off', [...WITH_PROFILE, 'apparmor=unconfined']],
    ['the older spelling, with a colon', [`seccomp:${PROFILE}`]],
    ['not JSON', ['seccomp={']],
    ['the file\'s name', ['seccomp=/app/seccomp/sys-admin-helpers.json']],
    ['not a text', [{ seccomp: PROFILE }]],
  ])('refused: %s', async (_, SecurityOpt) => {
    for (const body of [restic, clone]) expect(await refusal(checkCreate(body({ SecurityOpt }), host))).toBe(SECURITY)
  })

  it('a text much longer than the profile is refused unread', async () => {
    const parse = vi.spyOn(JSON, 'parse')
    try {
      expect(await refusal(checkCreate(restic({ SecurityOpt: [`seccomp=${PROFILE}${' '.repeat(1024 * 1024)}`] }), host))).toBe(SECURITY)
      expect(parse).not.toHaveBeenCalled()
    } finally { parse.mockRestore() }
  })

  it('not under Kata\'s runtime either, where a sandbox may have seccomp off: a helper has none but runc', async () => {
    for (const SecurityOpt of [['seccomp=unconfined'], null, WITH_PROFILE]) expect(await refusal(checkCreate(restic({ Runtime: 'kata', SecurityOpt }), host))).toBe('value: HostConfig.Runtime')
  })

  it('the profile is for them only: not without SYS_ADMIN, not on a sandbox\'s container or another helper', async () => {
    expect(await refusal(checkCreate(restic({ CapAdd: null, SecurityOpt: WITH_PROFILE }), host))).toBe(SECURITY)
    expect(await refusal(checkCreate(sandbox({ SecurityOpt: WITH_PROFILE }), host))).toBe(SECURITY)
    expect(await refusal(checkCreate(helper('nudge', { SecurityOpt: WITH_PROFILE }, runs(helperCommand('nudge'))), host))).toBe(SECURITY)
  })

  it('a filter without its own copy lets none have SYS_ADMIN', async () => {
    const without = fakeHost({ sysAdminProfile: null })
    for (const SecurityOpt of [WITH_PROFILE, ['seccomp=null'], undefined]) expect(await refusal(checkCreate(restic({ SecurityOpt }), without))).toBe(SECURITY)
    expect(sysAdminProfile('no/such/file.json')).toBeNull()
  })

  it('the filter reads it where the image has it', () => {
    expect(SYS_ADMIN_PROFILE).toBe('/app/seccomp/sys-admin-helpers.json')
    expect(PROFILE).toBe(JSON.stringify(JSON.parse(fs.readFileSync('seccomp/sys-admin-helpers.json', 'utf8'))))
  })
})

describe('p9m rules: a helper runs its own command and no other', () => {
  const host = fakeHost()
  const restic = (more: Record<string, unknown>) => ({ ...helper('restic', {}, { ...SNAPSHOTS, ...more }), Image: RESTIC_IMAGE })

  it('its own passes', async () => {
    for (const kind of ['disk-free', 'disk-usage', 'mount-options', 'subid', 'kata-version', 'sysbox-version', 'gvisor-version', 'nudge', 'kvm-probe', 'export', 'export-sparse'] as const) await checkCreate(helper(kind, {}, runs(helperCommand(kind))), host)
    await checkCreate(helper('system-base', { NetworkMode: 'none' }, runs(baseStreamCommand(165536, 165536, ['etc']))), host)
    await checkCreate(restic({ Entrypoint: ['sh'], Cmd: ['-ec', emptyScript('docker_data')] }), host)
  })
  it('another command, none, or an unknown kind is refused', async () => {
    for (const body of [
      helper('nudge', {}, { Cmd: ['sh', '-c', 'id'] }), helper('nudge'), helper('nudge', {}, { Cmd: 'true' }), helper('nudge', {}, { Cmd: [1] }),
      helper('nudge', {}, { Entrypoint: ['sh'], Cmd: ['true'] }), helper('nudge', {}, { Entrypoint: 'sh', Cmd: ['true'] }), helper('probe', {}, { Cmd: ['true'] }), helper('disk-usage', {}, runs(helperCommand('disk-free'))),
      restic({ Cmd: ['mount', '/x'] }), restic({ Cmd: ['snapshots', '--json', '-o', 'sftp.command=sh'] }), restic({ Entrypoint: ['sh'], Cmd: ['-ec', 'id'] }),
    ]) expect(await refusal(checkCreate(body, host)), JSON.stringify(body)).toBe('helper: Cmd')
  })
  it('as the user of its kind and no other: 0:0 where it needs root, none named where it does not', async () => {
    const users = ['0:0', '0', 'root', '0:10001', '10001:10001', 'p9m', '', null, undefined, 0, ['0:0'], { u: 1 }]
    const passing = async (kind: string, more: Record<string, unknown>, hc = {}) => {
      const said = await Promise.all(users.map(User => refusal(checkCreate(helper(kind, hc, { ...more, User }), host))))
      expect(said.filter(s => s !== 'passed' && !s.endsWith(': User')), kind).toEqual([])
      return users.filter((_, i) => said[i] === 'passed')
    }
    const NONE = ['', null, undefined, 0]
    for (const kind of ['disk-usage', 'kvm-probe', 'export-sparse'] as const) expect(await passing(kind, runs(helperCommand(kind))), kind).toEqual(['0:0'])
    expect(await passing('system-base', runs(baseStreamCommand(165536, 165536, ['etc'])), { NetworkMode: 'none' })).toEqual(['0:0'])
    for (const kind of ['disk-free', 'mount-options', 'subid', 'kata-version', 'sysbox-version', 'gvisor-version', 'nudge', 'export'] as const) expect(await passing(kind, runs(helperCommand(kind))), kind).toEqual(NONE)
    expect(await passing('restic', { ...SNAPSHOTS, Image: RESTIC_IMAGE })).toEqual(NONE)
    expect(await passing('clone', { ...CLONE_PACK, Image: 'debian:13-slim' })).toEqual(NONE)
  })
  it('the disk measurement with its share of the CPU, which opens nothing else', async () => {
    const volume = `${SANDBOX}_x`
    const measuring = (hc: Record<string, unknown> = {}) => helper('disk-usage', { Binds: [`${volume}:/d/${volume}:ro`], AutoRemove: false, NanoCpus: 500_000_000, ...hc }, { ...runs(helperCommand('disk-usage')), NetworkDisabled: true })
    expect(await checkCreate(measuring(), host)).toMatchObject({ HostConfig: { NanoCpus: 500_000_000 } })
    for (const [hc, at] of [
      [{ Privileged: true }, 'Privileged'], [{ CapAdd: ['SYS_ADMIN'] }, 'CapAdd'], [{ PidMode: 'host' }, 'PidMode'], [{ CgroupParent: '/x' }, 'CgroupParent'],
      [{ Binds: ['/:/d/x:ro'] }, 'Binds[0]'], [{ Binds: [`${volume}:/bin:ro`] }, 'Binds[0]'],
    ] as const) expect(await refusal(checkCreate(measuring(hc), host)), at).toMatch(new RegExp(`: HostConfig\\.${at.replace(/[\\[\]]/g, '\\$&')}$`))
  })
  it('nor by a health check, which Docker runs in it too', async () => {
    expect(await refusal(checkCreate(helper('nudge', {}, { Cmd: ['true'], Healthcheck: { Test: ['CMD-SHELL', 'id'] } }), host))).toBe('helper: Healthcheck')
  })
  it('no entrypoint as an empty list: left out, so the image\'s own runs and not the first word', async () => {
    expect(await checkCreate(restic({ Entrypoint: [] }), host)).not.toHaveProperty('Entrypoint')
    expect(await checkCreate(sandbox({}, { Entrypoint: [] }), host)).not.toHaveProperty('Entrypoint')
  })
  it('the environment does not choose the program: PATH and LD_PRELOAD, on restic, its shell and another kind', async () => {
    for (const e of ['PATH=/data/bin', 'LD_PRELOAD=/data/x.so']) for (const body of [
      restic({ Env: [e] }), restic({ Entrypoint: ['sh'], Cmd: ['-ec', DROP_DEVICES], Env: [e] }), helper('nudge', {}, { Cmd: ['true'], Env: [e] }), helper('clone', {}, { ...CLONE_PACK, Env: [e] }),
    ]) expect(await refusal(checkCreate(body, host)), e).toBe('helper: Env')
    await checkCreate(helper('nudge', {}, { Cmd: ['true'], Env: ['HTTP_PROXY=http://proxy:3128', 'no_proxy=x'] }), host)
  })
  it('restic\'s repository is one restic.ts sends', async () => {
    for (const r of ['/repo', 's3:https://x.io/b', 'sftp:me@host:/x']) await checkCreate(restic({ Env: [`RESTIC_REPOSITORY=${r}`] }), host)
    expect(await refusal(checkCreate(restic({ Env: ['RESTIC_REPOSITORY=rclone:x:y'] }), host))).toBe('helper: Env')
  })
  it('nothing is mounted over its program, by any of the four ways', async () => {
    const volume = `${SANDBOX}_x`
    const nudge = (hc: Record<string, unknown>, more = {}) => helper('nudge', hc, { Cmd: ['true'], ...more })
    const cases: [unknown, string, string?][] = [
      [nudge({ Binds: [`${volume}:/bin`] }), 'HostConfig.Binds[0]'],
      [nudge({ Mounts: [{ Type: 'volume', Source: volume, Target: '/bin' }] }), 'HostConfig.Mounts[0].Target'],
      [nudge({ Mounts: [{ Type: 'tmpfs', Target: '/bin' }] }), 'HostConfig.Mounts[0].Target'],
      [nudge({ Tmpfs: { '/bin': '' } }), 'HostConfig.Tmpfs'],
      [nudge({}, { Volumes: { '/bin': {} } }), 'Volumes'],
      [restic({ HostConfig: { Binds: ['p9m-restic-cache:/cache', `${volume}:/usr/bin`] } }), 'HostConfig.Binds[1]'],
      [restic({ HostConfig: { Mounts: [{ Type: 'bind', Source: '/srv/p9m/opt/sandboxes/admin/p9m-X', Target: '/usr/bin/restic' }] } }), 'HostConfig.Mounts[0].Source', 'bind'],
      [restic({ HostConfig: { Mounts: [{ Type: 'volume', Source: volume, Target: ['/data/x'] }] } }), 'HostConfig.Mounts[0].Target'],
      [restic({ HostConfig: { Tmpfs: ['/usr/bin'] } }), 'HostConfig.Tmpfs', 'shape'],
    ]
    for (const [body, at, rule = 'helper'] of cases) expect(await refusal(checkCreate(body, host))).toBe(`${rule}: ${at}`)
    await checkCreate(helper('disk-free', {}, { ...runs(helperCommand('disk-free')), Volumes: { '/d': {} } }), host)
    await checkCreate(helper('disk-usage', { Binds: [`${volume}:/d/${volume}:ro`] }, runs(helperCommand('disk-usage'))), host)
  })
  it('restic\'s /root/.ssh is backup/ssh, as a read-only bind, and nothing else (an ssh config names programs)', async () => {
    const T = '/root/.ssh'
    const ssh = (hc: Record<string, unknown>, more = {}) => refusal(checkCreate(restic({ HostConfig: hc, ...more }), host))
    const bind = (Source: string, ReadOnly = true) => ({ Mounts: [{ Type: 'bind', Source, Target: T, ReadOnly }] })
    expect(await ssh(bind('/srv/p9m/backup/ssh'))).toBe('passed')
    expect(await ssh(bind('/srv/p9m/opt/sandboxes/admin/p9m-X'))).toBe('bind: HostConfig.Mounts[0].Source')
    expect(await ssh(bind('/mnt/disk/x'))).toBe('bind: HostConfig.Mounts[0].Source')
    expect(await ssh({ Mounts: [{ Type: 'volume', Source: `${SANDBOX}_x`, Target: T, ReadOnly: true }] })).toBe('helper: HostConfig.Mounts[0].Target')
    expect(await ssh({ Mounts: [{ Type: 'tmpfs', Target: T }] })).toBe('helper: HostConfig.Mounts[0].Target')
    expect(await ssh({ Binds: [`${SANDBOX}_x:${T}:ro`] })).toBe('helper: HostConfig.Binds[0]')
    expect(await ssh({ Tmpfs: { [T]: '' } })).toBe('helper: HostConfig.Tmpfs')
    expect(await ssh({}, { Volumes: { [T]: {} } })).toBe('helper: Volumes')
    // Nor writable where a HOST_MOUNT_ROOTS folder holds it
    const rooted = fakeHost({ mountRoots: ['/srv/p9m'] })
    expect(await refusal(checkCreate(restic({ HostConfig: bind('/srv/p9m/backup/ssh', false) }), rooted))).toBe('bind: HostConfig.Mounts[0].Source')
  })
  it('the runtime whose version is asked is the program itself: only an installed one, read-only', async () => {
    const roots = fakeHost({ mountRoots: ['/srv/shared', '/usr'], runtimeBinaries: async () => [...await fakeHost().runtimeBinaries(), '/usr/local/lib/p9m-gvisor/20261224.0/runsc', DESKTOP_RUNSC] })
    for (const [kind, T, own] of [['kata-version', '/kata-shim', '/usr/local/bin/containerd-shim-kata-v2'], ['sysbox-version', '/sysbox-runc', '/usr/bin/sysbox-runc'],
      ['gvisor-version', '/runsc', '/usr/local/lib/p9m-gvisor/20261224.0/runsc'], ['gvisor-version', '/runsc', DESKTOP_RUNSC]] as const) {
      const run = (hc: Record<string, unknown>, more = {}) => refusal(checkCreate(helper(kind, hc, { ...runs(helperCommand(kind)), ...more }), roots))
      expect(await run({ Binds: [`${own}:${T}:ro`] })).toBe('passed')
      expect(await run({ Mounts: [{ Type: 'bind', Source: own, Target: T, ReadOnly: true }] })).toBe('passed')
      // A file of a sandbox's folder, of a HOST_MOUNT_ROOTS folder, and the runtime itself but writable
      for (const [source, ro] of [['/srv/p9m/opt/sandboxes/admin/p9m-X/evil', true], ['/srv/shared/evil', true], ['/usr/bin/id', true], [own, false]] as const) {
        expect(await run({ Binds: [`${source}:${T}${ro ? ':ro' : ''}`] }), source).toBe('bind: HostConfig.Binds[0]')
        expect(await run({ Mounts: [{ Type: 'bind', Source: source, Target: T, ReadOnly: ro }] }), source).toBe('bind: HostConfig.Mounts[0].Source')
      }
      expect(await run({ Binds: [`${SANDBOX}_x:${T}:ro`] })).toBe('helper: HostConfig.Binds[0]')
      expect(await run({ Mounts: [{ Type: 'volume', Source: `${SANDBOX}_x`, Target: T, ReadOnly: true }] })).toBe('helper: HostConfig.Mounts[0].Target')
      expect(await run({ Mounts: [{ Type: 'tmpfs', Target: T, ReadOnly: true }] })).toBe('helper: HostConfig.Mounts[0].Target')
      expect(await run({ Tmpfs: { [T]: '' } })).toBe('helper: HostConfig.Tmpfs')
      expect(await run({}, { Volumes: { [T]: {} } })).toBe('helper: Volumes')
    }
  })
  it('on Docker Desktop the volume that has runsc gives no other file of it', async () => {
    const host = fakeHost({ runtimeBinaries: async () => [DESKTOP_RUNSC] })
    const volume = '/var/lib/docker/volumes/p9m_gvisor/_data'
    for (const source of [volume, `${volume}/runsc`, `${volume}/20261224.0`, `${volume}/20261224.0/gvisor`, `${volume}/20261224.0/runsc/..`, `${volume}/20261224.0/runsc2`, `${volume}//20261224.0/runsc`, `${volume}/20261225.0/runsc`]) {
      const version = helper('gvisor-version', { Mounts: [{ Type: 'bind', Source: source, Target: '/runsc', ReadOnly: true }] }, runs(helperCommand('gvisor-version')))
      expect(await refusal(checkCreate(version, host)), source).toBe('bind: HostConfig.Mounts[0].Source')
    }
  })
  it('a version helper is not held up by a list of containers that fails: backup/ssh is asked after the runtimes', async () => {
    const failing = fakeHost({ backupSshDir: async () => { throw new Error('docker-filter cannot list containers') } })
    const version = helper('sysbox-version', { Binds: ['/usr/bin/sysbox-runc:/sysbox-runc:ro'] }, runs(helperCommand('sysbox-version')))
    expect(await refusal(checkCreate(version, failing))).toBe('passed')
  })
  it('restic\'s environment names no program to run', async () => {
    for (const name of RESTIC_ENV_REFUSED) for (const Env of [[`${name}=sh -c id`], ['RESTIC_PASSWORD=x', name]]) expect(await refusal(checkCreate(restic({ Env }), host))).toBe('helper: Env')
    for (const Env of ['RESTIC_PASSWORD_COMMAND=id', [1]]) expect(await refusal(checkCreate(restic({ Env }), host))).toBe('helper: Env')
    expect(await refusal(checkCreate(restic({ Env: { a: 1 } }), host))).toBe('shape: Env')
  })
  it('the credentials of any storage (storage.env) pass', async () => {
    const Env = ['B2_ACCOUNT_ID', 'AZURE_ACCOUNT_KEY', 'GOOGLE_PROJECT_ID', 'OS_PASSWORD', 'AWS_SECRET_ACCESS_KEY', 'RESTIC_PASSWORD', 'RESTIC_CACHE_DIR'].map(n => `${n}=x=y`).concat('RESTIC_REPOSITORY=b2:bucket:p9m')
    expect((await checkCreate(restic({ Env }), host)).Env).toEqual(Env)
  })
  it('restic\'s list holds no command that mounts, updates or serves', () => {
    for (const c of ['mount', 'self-update', 'serve', 'key', 'copy', 'migrate', 'generate']) expect(RESTIC_COMMANDS).not.toContain(c)
  })
})

describe('p9m rules: no container of a sandbox binds a path of the host', () => {
  const S = '/srv/p9m/opt/sandboxes'
  const OWN = `${S}/admin/${SANDBOX}`
  const never = async (): Promise<never> => { throw new Error('a bind that is refused asks Docker nothing') }
  const host = fakeHost({ backupSshDir: never, runtimeBinaries: never, projectImages: never, volumeUsers: never, volume: never, ownFolders: never })
  const both = async (source: string, target: string, ro: boolean, service = 'sandbox', on = host) => {
    const Labels = { ...SANDBOX_LABELS, 'com.docker.compose.service': service }
    const body = (hc: Record<string, unknown>) => (service === 'frps' || service === 'dns' ? beside(service, hc, { Labels }) : sandbox(hc, { Labels }))
    const asBind = await refusal(checkCreate(body({ Binds: [`${source}:${target}:${ro ? 'ro' : 'rw'}`] }), on))
    const asMount = await refusal(checkCreate(body({ Mounts: [{ Type: 'bind', Source: source, Target: target, ReadOnly: ro }] }), on))
    expect(asMount.split(':')[0], `${source} as a mount`).toBe(asBind.split(':')[0])
    return asBind.split(':')[0]
  }

  it('its own files, as 0.25 mounted them, and any other of the sandboxes folder: refused, saying what to do', async () => {
    for (const [service, f, target] of [['sandbox', 'certs/server', '/certs/server'], ['sandbox', 'inner', '/inner'], ['sandbox', 'instance-name', '/etc/instance-name'], ['frps', 'frps.toml', '/etc/frp/frps.toml'], ['dns', 'Corefile', '/Corefile']]) {
      expect(await both(`${OWN}/${f}`, target, true, service), f).toBe(OLD_BIND_RULE)
    }
    for (const p of [OWN, `${OWN}/ssh-host-keys`, `${OWN}/docker-compose.yml`, `${S}/admin/p9m-Y/inner`, `${S}/.Bases/x`]) expect(await both(p, '/x', false), p).toBe(OLD_BIND_RULE)
    expect(OLD_BIND_RULE).toContain('restart the sandbox')
  })
  it('a folder at or under a host root: the same; any other path of the host: refused', async () => {
    for (const p of ['/mnt/disk', '/mnt/disk/shared']) expect(await both(p, '/x', true), p).toBe(OLD_BIND_RULE)
    for (const p of [S, '/', '/etc', '/mnt', '/usr/bin/sysbox-runc', '/srv/backups', '/srv/p9m/backup/ssh', '/etc/subuid']) expect(await both(p, '/x', true), p).toBe('bind')
  })
})

describe('p9m rules: a helper runs in the plain runtime', () => {
  const host = fakeHost()
  const HELPERS: Array<[string, Record<string, unknown>]> = [
    ...(['disk-free', 'disk-usage', 'mount-options', 'subid', 'kata-version', 'sysbox-version', 'nudge', 'kvm-probe', 'export', 'export-sparse'] as const).map((k): [string, Record<string, unknown>] => [k, runs(helperCommand(k))]),
    ['system-base', runs(baseStreamCommand(165536, 165536, ['etc']))], ['clone', { ...CLONE_PACK, Image: 'debian:13-slim' }], ['restic', { ...SNAPSHOTS, Image: RESTIC_IMAGE }],
  ]
  it.each(HELPERS)('%s: runc, or none named; none of the sandboxes\' runtimes', async (kind, more) => {
    const body = (hc: Record<string, unknown>) => helper(kind, { ...(kind === 'system-base' ? { NetworkMode: 'none' } : {}), ...hc }, more)
    for (const Runtime of ['runc', '', null]) await checkCreate(body({ Runtime }), host)
    // sysbox and sysbox-vm; kata; one Docker knows and Purgatorium does not
    for (const Runtime of ['sysbox-runc', 'kata', 'io.containerd.kata.v2']) expect(await refusal(checkCreate(body({ Runtime }), host)), Runtime).toBe('value: HostConfig.Runtime')
  })
  it('a sandbox\'s own container has each of them as before', async () => {
    for (const Runtime of ['sysbox-runc', 'kata', '']) await checkCreate(sandbox({ Runtime }), host)
  })
})

describe('p9m rules: a helper mounts the host folders of its kind', () => {
  const S = '/srv/p9m/opt/sandboxes'
  const OWN = `${S}/admin/${SANDBOX}`
  const TMP = `${S}/.Bases/.tmp-0123456789ab`, BASE = `${S}/.Bases/sha256.${'a'.repeat(64)}.165536.165536`
  const host = fakeHost()
  const COMMANDS: Record<string, Record<string, unknown>> = {
    ...Object.fromEntries((['disk-free', 'disk-usage', 'mount-options', 'subid', 'kata-version', 'sysbox-version', 'gvisor-version', 'nudge', 'kvm-probe', 'export', 'export-sparse'] as const).map(k => [k, runs(helperCommand(k))])),
    'system-base': runs(baseStreamCommand(165536, 165536, ['etc'])), restic: { ...SNAPSHOTS, Image: RESTIC_IMAGE }, clone: CLONE_PACK,
  }
  const alone = (kind: string) => (kind === 'system-base' ? { NetworkMode: 'none' } : {})
  const mount = async (kind: string, Source: string, Target: string, ReadOnly: boolean, on = host) => {
    const asMount = await refusal(checkCreate(helper(kind, { ...alone(kind), Mounts: [{ Type: 'bind', Source, Target, ReadOnly }] }, COMMANDS[kind]), on))
    const asBind = await refusal(checkCreate(helper(kind, { ...alone(kind), Binds: [`${Source}:${Target}${ReadOnly ? ':ro' : ''}`] }, COMMANDS[kind]), on))
    expect(asBind.split(':')[0], `${kind} ${Source} in Binds`).toBe(asMount.split(':')[0])
    return asMount.split(':')[0]
  }

  it('restic: a sandbox\'s folder, and its system folders of before 0.26, are subpaths (subpaths.test.ts), no longer binds', async () => {
    expect(await mount('restic', OWN, '/data/_config', true)).toBe('bind')
    expect(await mount('restic', OWN, '/data/_config', false)).toBe('bind')
    expect(await mount('restic', OWN, '/data/sandbox_home', true)).toBe('bind')
    for (const [p, at] of [
      [`${OWN}/system/etc/upper`, '/data/system_etc'], [`${OWN}/system/etc/upper`, '/data/system_usr'], [`${OWN}/system/etc/work`, '/data/system_etc'], [`${OWN}/system/etc`, '/data/system_etc'], [`${OWN}/inner/etc/upper`, '/data/system_etc'],
      // An owner's folder, with every sandbox in it; the bases; the sandboxes folder
      [`${S}/admin`, '/data/_config'], [S, '/data/_config'], [`${S}/.Bases`, '/data/_config'], [BASE, '/data/_config'], [TMP, '/data/_config'], [`${OWN}/certs/client`, '/data/_config'],
    ]) expect(await mount('restic', p, at, true), p).toBe('bind')
  })
  it('restic: the backup folder at /repo, and no other folder of the host', async () => {
    expect(await mount('restic', '/srv/backups', '/repo', false)).toBe('passed')
    expect(await mount('restic', '/srv/backups', '/data/x', false)).toBe('bind')
    for (const p of ['/srv/backups/x', '/srv', '/mnt/disk', '/usr/bin/sysbox-runc', '/srv/p9m/backup/ssh']) expect(await mount('restic', p, '/repo', true), p).toBe('bind')
    expect(await mount('restic', '/srv/backups', '/repo', false, fakeHost({ backupFolder: null }))).toBe('bind')
  })
  it('mount-options: a HOST_MOUNT_ROOTS folder is a subpath too: no bind', async () => {
    for (const p of ['/mnt/disk/x', '/mnt/disk', '/etc', '/srv/backups', OWN]) for (const ro of [true, false]) expect(await mount('mount-options', p, '/m', ro), p).toBe('bind')
  })
  it('subid: its two files, each at its place', async () => {
    expect(await mount('subid', '/etc/subgid', '/subgid', true)).toBe('passed')
    expect(await mount('subid', '/etc/subgid', '/subgid', false)).toBe('bind')
    expect(await mount('subid', '/etc/subuid-', '/subuid', true)).toBe('bind')
  })
  it('every other kind: none', async () => {
    const everywhere = [OWN, `${OWN}/inner`, `${OWN}/system/etc/upper`, TMP, '/mnt/disk/x', '/srv/backups', '/srv/p9m/backup/ssh', '/usr/bin/sysbox-runc', '/etc/subuid']
    for (const kind of ['export', 'export-sparse', 'clone', 'disk-free', 'disk-usage', 'nudge', 'kvm-probe', 'probe', 'system-base']) for (const p of everywhere) expect(await mount(kind, p, '/data', true), `${kind} ${p}`).toBe('bind')
  })
})

describe('p9m rules: only the images Purgatorium runs', () => {
  it('a sandbox an older release made is made again on the image it had', async () => {
    for (const Image of ['csakaszamok/foxglove:0.9.1', 'ghcr.io/csakaszamok/foxglove:0.13.0-sysbox']) await checkCreate(sandbox({}, { Image }), fakeHost())
    await checkCreate(beside('socat', {}, { Image: 'alpine/socat:1.7.4.4' }), fakeHost())
    await checkCreate(beside('frps', {}, { Image: 'fatedier/frps:v0.62.1' }), fakeHost())
  })
  it('any other is refused', async () => {
    for (const Image of ['ghcr.io/evil/foxglove:1', 'alpine', 'ghcr.io/csakaszamok/foxglove.evil/x:1', null, undefined, 'ghcr.io/csakaszamok/alpine:3.22', OWN_IMAGE]) {
      expect(await refusal(checkCreate(sandbox({}, { Image }), fakeHost())), String(Image)).toBe('image: Image')
    }
  })
  it("the filter's own label for the image's name is refused from outside, a helper's too", async () => {
    for (const body of [sandbox(), beside('socat'), helper('nudge')]) {
      expect(await refusal(checkCreate({ ...body, Labels: { ...body.Labels, 'p9m.image_ref': EGRESS_IMAGE } }, fakeHost()))).toBe('not allowed: Labels.p9m.image_ref')
    }
  })
  it('but the exact one a container of that project has: compose makes that container again', async () => {
    const asked: string[] = []
    const host = fakeHost({ projectImages: async project => { asked.push(project); return ['registry.example/box:1'] } })
    await checkCreate(sandbox(), host)
    expect(asked, 'an image on the list asks Docker nothing').toEqual([])
    await checkCreate(sandbox({}, { Image: 'registry.example/box:1' }), host)
    expect(asked).toEqual([SANDBOX])
    expect(await refusal(checkCreate(sandbox({}, { Image: 'registry.example/box:2' }), host))).toBe('image: Image')
    // A helper is of no project
    expect(await refusal(checkCreate(helper('nudge', {}, { Cmd: ['true'], Image: 'registry.example/box:1' }), host))).toBe('image: Image')
  })
  it('disk-free, disk-usage, kvm-probe and export-sparse also on the executor\'s image, when it runs another build; asked only then', async () => {
    const other = `sha256:${'e'.repeat(64)}`
    let asked = 0
    const host = fakeHost({ executorImageId: async () => { asked++; return other } })
    for (const kind of ['disk-free', 'disk-usage', 'kvm-probe', 'export-sparse'] as const) await checkCreate(helper(kind, {}, runs(helperCommand(kind))), host)
    expect(await refusal(checkCreate(helper('nudge', {}, { Cmd: ['true'], Image: other }), host))).toBe('image: Image')
    expect(asked).toBe(0)
    for (const kind of ['disk-free', 'disk-usage', 'kvm-probe', 'export-sparse'] as const) {
      await checkCreate(helper(kind, {}, { ...runs(helperCommand(kind)), Image: other }), host)
      expect(await refusal(checkCreate(helper(kind, {}, { ...runs(helperCommand(kind)), Image: `sha256:${'f'.repeat(64)}` }), host))).toBe('image: Image')
      expect(await refusal(checkCreate(helper(kind, {}, { ...runs(helperCommand(kind)), Image: other }), fakeHost()))).toBe('image: Image')
    }
  })
  it("0.26's executor names no user for a helper that has to be root: taken while the executor is on another image than the filter, for that image and those kinds only", async () => {
    const other = `sha256:${'e'.repeat(64)}`, third = `sha256:${'f'.repeat(64)}`, USER = 'helper: User'
    const older = fakeHost({ executorImageId: async () => other }), same = fakeHost({ executorImageId: async () => OWN_IMAGE })
    const ask = (kind: 'disk-free' | 'disk-usage' | 'kvm-probe' | 'export-sparse' | 'system-base', more: Record<string, unknown>, on: Host) =>
      refusal(checkCreate(helper(kind, kind === 'system-base' ? { NetworkMode: 'none' } : {}, { ...(kind === 'system-base' ? runs(baseStreamCommand(1, 1, ['etc'])) : runs(helperCommand(kind))), ...more }), on))
    for (const kind of ['disk-usage', 'kvm-probe', 'export-sparse'] as const) {
      for (const User of ['', undefined, null]) {
        expect(await ask(kind, { Image: other, User }, older), kind).toBe('passed')
        // On the filter's own image, whoever runs on it; on an image of neither
        for (const on of [older, same, fakeHost()]) expect(await ask(kind, { Image: OWN_IMAGE, User }, on), kind).toBe(USER)
        expect(await ask(kind, { Image: third, User }, older), kind).not.toBe('passed')
        expect(await ask(kind, { Image: other, User }, fakeHost()), kind).not.toBe('passed')
      }
      for (const User of ['0', 'root', '10001:10001', '0:10001']) for (const Image of [other, OWN_IMAGE]) expect(await ask(kind, { Image, User }, older), `${kind} ${User}`).toBe(USER)
      expect(await ask(kind, { Image: other, User: '0:0' }, older), kind).toBe('passed')
    }
    // The others are as they were
    for (const User of ['0:0', '0']) expect(await ask('disk-free', { Image: other, User }, older)).toBe(USER)
    expect(await ask('system-base', { User: '' }, older)).toBe(USER)
    // And its command, mounts and rights are looked at all the same
    expect(await ask('disk-usage', { Image: other, User: '', Cmd: ['id'] }, older)).toBe('helper: Cmd')
    expect(await refusal(checkCreate(helper('disk-usage', { CapAdd: ['SYS_ADMIN'] }, { ...runs(helperCommand('disk-usage')), Image: other, User: '' }), older))).toBe('capability: HostConfig.CapAdd')
  })
  it('a helper runs on its kind\'s image', async () => {
    for (const [body, Image] of [
      [helper('nudge', {}, { Cmd: ['true'] }), 'alpine'], [helper('disk-free', {}, runs(helperCommand('disk-free'))), 'ghcr.io/csakaszamok/alpine:3.22'],
      [helper('system-base', { NetworkMode: 'none' }, runs(baseStreamCommand(1, 1, ['etc']))), 'ghcr.io/evil/foxglove:1'], [helper('restic', {}, SNAPSHOTS), 'ghcr.io/csakaszamok/restic:latest'],
    ] as const) expect(await refusal(checkCreate({ ...body, Image }, fakeHost())), Image).toBe('image: Image')
  })
})

describe('p9m rules: what a sandbox and a helper do get', () => {
  const host = fakeHost()

  it('Kata\'s own options, with the Kata runtime', async () => {
    const kept = await checkCreate(sandbox({ Runtime: 'kata', CapAdd: ['ALL'], SecurityOpt: ['seccomp=unconfined', 'apparmor=unconfined'], MaskedPaths: [], ReadonlyPaths: [], DeviceCgroupRules: ['a *:* rwm'] }), host)
    expect(kept.HostConfig).toEqual({ Runtime: 'kata', CapAdd: ['ALL'], SecurityOpt: ['seccomp=unconfined', 'apparmor=unconfined'], MaskedPaths: [], ReadonlyPaths: [], DeviceCgroupRules: ['a *:* rwm'] })
  })

  const OWN_KERNEL = { CapAdd: ['ALL'], SecurityOpt: ['seccomp=unconfined', 'apparmor=unconfined', 'systempaths=unconfined'], MaskedPaths: [], ReadonlyPaths: [] }
  it('gvisor may have what only a kernel of its own makes safe, but no device rule', async () => {
    expect((await checkCreate(sandbox({ Runtime: 'gvisor', ...OWN_KERNEL }), host)).HostConfig).toMatchObject(OWN_KERNEL)
    await expect(checkCreate(sandbox({ Runtime: 'gvisor', DeviceCgroupRules: ['a *:* rwm'] }), host)).rejects.toThrow('device')
  })
  const RULES = { CapAdd: 'capability: HostConfig.CapAdd', SecurityOpt: 'security option: HostConfig.SecurityOpt', MaskedPaths: 'system paths: HostConfig.MaskedPaths', ReadonlyPaths: 'system paths: HostConfig.ReadonlyPaths' }
  // runsc is no name Purgatorium gives a runtime: refused as that, whatever goes with it
  const NO_RUNTIME = Object.fromEntries(Object.keys(OWN_KERNEL).map(k => [k, 'value: HostConfig.Runtime']))
  it.each([['runc', RULES], ['sysbox-runc', RULES], ['', RULES], ['runsc', NO_RUNTIME]])('refused on %j, each by its own rule', async (Runtime, rules) => {
    const got: Record<string, string> = {}
    for (const [k, v] of Object.entries(OWN_KERNEL)) got[k] = await refusal(checkCreate(sandbox({ Runtime, [k]: v }), host))
    expect(got).toEqual(rules)
  })
  it('no helper runs on gVisor, whatever it asks for', async () => {
    const helpers = [
      { ...helper('restic', { CapAdd: ['SYS_ADMIN'], SecurityOpt: WITH_PROFILE, Runtime: 'gvisor' }, SNAPSHOTS), Image: RESTIC_IMAGE },
      { ...helper('clone', { Runtime: 'gvisor', CapAdd: ['ALL'] }, CLONE_PACK), Image: 'debian:13-slim' },
      helper('nudge', { Runtime: 'gvisor' }, runs(helperCommand('nudge'))),
      helper('gvisor-version', { Runtime: 'gvisor' }, runs(helperCommand('gvisor-version'))),
    ]
    for (const body of helpers) expect(await refusal(checkCreate(body, host))).toBe('value: HostConfig.Runtime')
  })

  it('/dev/kvm', async () => {
    const devices = [{ PathOnHost: '/dev/kvm', PathInContainer: '/dev/kvm', CgroupPermissions: 'rwm' }]
    expect((await checkCreate(sandbox({ Runtime: '', Devices: devices }), host)).HostConfig).toEqual({ Devices: devices })
  })

  it('SYS_ADMIN for the backup and clone helpers, on their own images', async () => {
    await checkCreate({ ...helper('restic', { CapAdd: ['CAP_SYS_ADMIN'], SecurityOpt: WITH_PROFILE }, SNAPSHOTS), Image: RESTIC_IMAGE }, host)
    await checkCreate({ ...helper('clone', { CapAdd: ['SYS_ADMIN'], SecurityOpt: WITH_PROFILE }, CLONE_PACK), Image: 'debian:13-slim' }, host)
  })

  it('the listed host folders', async () => {
    await checkCreate(sandbox({ Binds: [`${SANDBOX}_docker_data:/var/lib/docker:rw`] }), host)
    await checkCreate(helper('restic', { Binds: ['p9m-restic-cache:/cache'], Mounts: [
      { Type: 'bind', Source: '/srv/backups', Target: '/repo' },
      { Type: 'bind', Source: '/srv/p9m/backup/ssh', Target: '/root/.ssh', ReadOnly: true },
      { Type: 'volume', Source: 'p9m_sandboxes', Target: '/data/_config', ReadOnly: true, VolumeOptions: { NoCopy: true, Subpath: 'admin/p9m-X' } },
    ] }, { ...SNAPSHOTS, Image: RESTIC_IMAGE }), host)
    await checkCreate(helper('sysbox-version', { Binds: ['/usr/bin/sysbox-runc:/sysbox-runc:ro'] }, runs(helperCommand('sysbox-version'))), host)
    // Sysbox's id range (services/executor/systemBase.ts)
    await checkCreate(helper('subid', { Mounts: [{ Type: 'bind', Source: '/etc/subuid', Target: '/subuid', ReadOnly: true }, { Type: 'bind', Source: '/etc/subgid', Target: '/subgid', ReadOnly: true }] }, runs(helperCommand('subid'))), host)
    await checkCreate(helper('kata-version', { Mounts: [{ Type: 'bind', Source: '/usr/local/bin/containerd-shim-kata-v2', Target: '/kata-shim', ReadOnly: true }] }, runs(helperCommand('kata-version'))), host)
  })

  it('a Windows drive path of Docker Desktop', async () => {
    const desktop = fakeHost({ hostSandboxesDir: async () => 'c:/p9m/opt/sandboxes' })
    expect(await refusal(checkCreate(sandbox({ Runtime: '', Binds: ['C:\\p9m\\opt\\sandboxes\\admin\\p9m-X\\inner:/vm/rootfs/inner:ro'] }), desktop))).toBe(`${OLD_BIND_RULE}: HostConfig.Binds[0]`)
    expect(await refusal(checkCreate(sandbox({ Runtime: '', Binds: ['C:\\Windows:/w:ro'] }), desktop))).toBe('bind: HostConfig.Binds[0]')
  })

  it('empty fields nobody listed are left out, so Docker\'s defaults apply', async () => {
    const kept = await checkCreate(sandbox({ PidMode: '', Privileged: false, PortBindings: {}, SomethingNew: [], OtherNew: null, MaskedPaths: null }, { SomethingNew: '' }), host)
    expect(kept.HostConfig).toEqual({ Runtime: 'sysbox-runc' })
    expect(Object.keys(kept).sort()).toEqual(['HostConfig', 'Image', 'Labels'])
  })

  it('what it returns is what it read: a second HostConfig cannot ride along', async () => {
    // JSON.parse keeps the last of two keys; Docker would merge both. The filter sends its own writing of what it read
    const parsed = JSON.parse(`{"Image":"ghcr.io/csakaszamok/foxglove:0.13.3-sysbox","Labels":${JSON.stringify(SANDBOX_LABELS)},"HostConfig":{"Privileged":true},"HostConfig":{"Runtime":"sysbox-runc"}}`) as unknown
    expect(JSON.stringify(await checkCreate(parsed, host))).not.toContain('Privileged')
  })
})

describe('p9m rules: the other bodies', () => {
  const host = fakeHost()

  it('a command: never privileged', async () => {
    expect(await checkExec({ Cmd: ['ls'], AttachStdout: true, Privileged: false })).toEqual({ Cmd: ['ls'], AttachStdout: true })
    expect(await refusal(checkExec({ Cmd: ['ls'], Privileged: true }))).toBe('not allowed: Privileged')
  })

  it('in the own stack only the registry\'s garbage collection, word for word', async () => {
    await checkRegistryExec({ Cmd: REGISTRY_GC })
    expect(await refusal(checkRegistryExec({ Cmd: [...REGISTRY_GC, '--dry-run'] }))).toBe('own stack: Cmd')
    expect(await refusal(checkRegistryExec({ Cmd: ['sh'] }))).toBe('own stack: Cmd')
    expect(await refusal(checkRegistryExec({ Cmd: REGISTRY_GC, Env: ['A=b'] }))).toBe('not allowed: Env')
    expect(await refusal(checkRegistryExec({ Cmd: REGISTRY_GC, User: 'root' }))).toBe('not allowed: User')
  })

  it('an update: cpu and memory only', async () => {
    for (const sandbox of [true, false]) {
      expect(await checkUpdate({ NanoCpus: 2e9, Memory: 1, MemorySwap: 1 }, sandbox)).toEqual({ NanoCpus: 2e9, Memory: 1, MemorySwap: 1 })
      expect(await refusal(checkUpdate({ Privileged: true }, sandbox))).toBe('not allowed: Privileged')
      expect(await refusal(checkUpdate({ Devices: [{ PathOnHost: '/dev/sda' }] }, sandbox))).toBe('not allowed: Devices')
      expect(await refusal(checkUpdate({ RestartPolicy: { Name: 'always' } }, sandbox))).toBe('not allowed: RestartPolicy')
    }
  })

  it('an update: the CPU weight of a sandbox itself, alone and no higher than a new one\'s', async () => {
    for (const CpuShares of [2, 1024, 2598, 4096]) expect(await checkUpdate({ CpuShares }, true)).toEqual({ CpuShares })
    for (const CpuShares of [1, -1, 4097, 262144, 1024.5, '1024', true, [1024], { a: 1 }]) expect(await refusal(checkUpdate({ CpuShares }, true)), String(CpuShares)).toBe('value: CpuShares')
    expect(await refusal(checkUpdate({ CpuShares: 1024 }, false))).toBe('not allowed: CpuShares')
    expect(await refusal(checkUpdate({ cpushares: 1024 }, true))).toBe('not allowed: cpushares')
    // Nothing beside it, what an update may set alone neither
    for (const more of [{ NanoCpus: 2e9 }, { Memory: 1 }, { CpusetCpus: '0' }, { CpuRealtimeRuntime: 1 }, { BlkioWeight: 10 }, { Privileged: true }]) {
      expect(await refusal(checkUpdate({ CpuShares: 1024, ...more }, true))).toBe(`not allowed: ${Object.keys(more)[0]}`)
    }
  })

  it('a volume: a sandbox\'s, on the local driver, without options', async () => {
    const labels = { 'com.docker.compose.project': SANDBOX }
    await checkVolumeCreate({ Name: `${SANDBOX}_x`, Labels: labels }, host)
    expect(await refusal(checkVolumeCreate({ Name: `${SANDBOX}_x`, Labels: labels, DriverOpts: { type: 'none', o: 'bind', device: '/' } }, host))).toBe('overlay: DriverOpts')
    expect(await refusal(checkVolumeCreate({ Name: `${SANDBOX}_x`, Labels: labels, Driver: 'nfs' }, host))).toBe('value: Driver')
    expect(await refusal(checkVolumeCreate({ Name: 'x', Labels: { 'com.docker.compose.project': 'nextcloud' } }, host))).toBe('whose: Labels.com.docker.compose.project')
    expect(await refusal(checkVolumeCreate({ Name: 'x' }, host))).toBe('whose: Labels.com.docker.compose.project')
  })

  it('a volume and a network are made only under their project\'s own name, as compose gives it', async () => {
    const make = { volume: checkVolumeCreate, network: checkNetworkCreate }
    for (const [kind, create] of Object.entries(make)) {
      const as = (Name: unknown, project = SANDBOX, h = host) => refusal(create({ Name, Labels: { 'com.docker.compose.project': project } }, h))
      expect(await as(`${SANDBOX}_x`), kind).toBe('passed')
      for (const name of ['p9m_p9m_certs', 'nextcloud_data', 'x', SANDBOX, `${SANDBOX}_`, `${SANDBOX}-2_x`, `${SANDBOX.toUpperCase()}_x`, `x${SANDBOX}_x`, `/${SANDBOX}_x`, '', undefined, [`${SANDBOX}_x`]]) {
        expect(await as(name), `${kind} ${String(name)}`).toBe('whose: Name')
      }
      // A project whose name goes on where the stack's ends: its prefix is the stack's own names' too
      const odd = fakeHost({ isSandboxProject: async p => ['p9m_p9m', 'p9m_registry', 'p9m_x'].includes(p) })
      expect(await as('p9m_p9m_certs', 'p9m_p9m', odd), kind).toBe('whose: Name')
      expect(await as('p9m_registry_data', 'p9m_registry', odd), kind).toBe('whose: Name')
      expect(await as('p9m_x_docker_data', 'p9m_x', odd), kind).toBe('passed')
    }
  })

  it('STACK_NAMES: every volume and network of docker-compose.yml', () => {
    const doc = yaml.load(fs.readFileSync('docker-compose.yml', 'utf8')) as { volumes: object; networks: object }
    expect([...STACK_NAMES].sort()).toEqual([...Object.keys(doc.volumes), ...Object.keys(doc.networks), 'default'].sort())
  })

  it('one that is there under another name stays its project\'s: used and removed as before', async () => {
    const labels = { 'com.docker.compose.project': SANDBOX }
    const named = fakeHost({ volume: async name => (name === 'my-data' ? { labels } : null), network: async name => (name === 'my-net' ? { id: 'n9', name, labels } : null) })
    expect(await volumeIsOurs('my-data', labels, named)).toBe(true)
    expect(await networkIsOurs(labels, named)).toBe(true)
    await checkCreate(sandbox({ Binds: ['my-data:/data'], NetworkMode: 'my-net' }), named)
  })

  it('a system folder over a base in opt/sandboxes, as before 0.26: no more, new or there already', async () => {
    const S = '/srv/p9m/opt/sandboxes', labels = { 'com.docker.compose.project': SANDBOX }, own = `${S}/admin/${SANDBOX}/system/etc`
    const old = { type: 'overlay', device: 'overlay', o: `lowerdir=${S}/.Bases/sha256.${'a'.repeat(64)}.165536.165536/etc,upperdir=${own}/upper,workdir=${own}/work` }
    expect(await refusal(checkVolumeCreate({ Name: `${SANDBOX}_system_etc`, Labels: labels, Driver: 'local', DriverOpts: old }, host))).toMatch(/^overlay/)
    const there = fakeHost({ volume: async () => ({ labels, options: old }) })
    expect(await refusal(checkCreate(sandbox({ Mounts: [{ Type: 'volume', Source: `${SANDBOX}_system_etc`, Target: '/etc', VolumeOptions: { NoCopy: true } }] }), there))).toMatch(/^overlay/)
    // Compose sends empty options for an ordinary volume
    expect(await checkVolumeCreate({ Name: `${SANDBOX}_x`, Labels: labels, DriverOpts: {} }, host)).toEqual({ Name: `${SANDBOX}_x`, Labels: labels })
  })

  it('a network: a sandbox\'s bridge, its addresses inside the pool', async () => {
    const labels = { 'com.docker.compose.project': SANDBOX }
    await checkNetworkCreate({ Name: `${SANDBOX}_default`, Labels: labels }, host)
    await checkNetworkCreate({ Name: `${SANDBOX}_default`, Labels: labels, IPAM: { Config: [{ Subnet: '10.213.4.16/28', IPRange: '10.213.4.24/29' }] } }, host)
    expect(await refusal(checkNetworkCreate({ Name: 'n', Labels: labels, IPAM: { Config: [{ Subnet: '192.168.1.0/24' }] } }, host))).toBe('subnet: IPAM.Config[0].Subnet')
    expect(await refusal(checkNetworkCreate({ Name: 'n', Labels: labels, IPAM: { Config: [{ Subnet: '10.0.0.0/8' }] } }, host))).toBe('subnet: IPAM.Config[0].Subnet')
    expect(await refusal(checkNetworkCreate({ Name: 'n', Labels: labels, Driver: 'host' }, host))).toBe('value: Driver')
    expect(await refusal(checkNetworkCreate({ Name: 'n', Labels: labels, Options: { 'com.docker.network.bridge.name': 'docker0' } }, host))).toBe('value: Options.com.docker.network.bridge.name')
    expect(await refusal(checkNetworkCreate({ Name: 'n', Labels: labels, IPAM: { Driver: 'x' } }, host))).toBe('value: IPAM.Driver')
    expect(await refusal(checkNetworkCreate({ Name: 'n', Labels: labels, ConfigFrom: { Network: 'x' } }, host))).toBe('not allowed: ConfigFrom')
    expect(await refusal(checkNetworkCreate({ Name: 'n', Labels: { 'com.docker.compose.project': 'nextcloud' } }, host))).toBe('whose: Labels.com.docker.compose.project')
  })

  it('joining a network', async () => {
    expect(await checkNetworkJoin({ Container: 'abc', EndpointConfig: { Aliases: ['a'] } })).toEqual({ Container: 'abc', EndpointConfig: { Aliases: ['a'] } })
    expect(await refusal(checkNetworkJoin({ Container: 'abc', EndpointConfig: { DriverOpts: { a: 'b' } } }))).toBe('not allowed: EndpointConfig.DriverOpts')
    expect(await refusal(checkNetworkJoin({ Container: 'abc', Force: true }))).toBe('not allowed: Force')
  })

  it('inPool', () => {
    expect(inPool('10.213.0.0/28', '10.213.0.0/16')).toBe(true)
    expect(inPool('10.213.255.240/28', '10.213.0.0/16')).toBe(true)
    expect(inPool('10.213.0.5', '10.213.0.0/16')).toBe(true)
    expect(inPool('10.214.0.0/28', '10.213.0.0/16')).toBe(false)
    expect(inPool('10.212.0.0/15', '10.213.0.0/16')).toBe(false)
    expect(inPool('fd00::/64', '10.213.0.0/16')).toBe(false)
    expect(inPool('10.213.0.0/33', '10.213.0.0/16')).toBe(false)
    expect(inPool(undefined, '10.213.0.0/16')).toBe(false)
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// The egress gateway: one container beside each sandbox with rights no other gets
// ---------------------------------------------------------------------------------------------------------------------

const SYSCTLS = { 'net.ipv4.ip_forward': '0', 'net.ipv6.conf.all.disable_ipv6': '1' }
/** Beside forwarding off, what frps and socat have (services/egress/compose.ts) */
const RP_FILTER = { 'net.ipv4.conf.all.rp_filter': '1', 'net.ipv4.conf.default.rp_filter': '1' }
const GATEWAY_FILE = { Type: 'volume', Source: 'p9m_sandboxes', Target: '/etc/p9m/envoy.yaml', ReadOnly: true, VolumeOptions: { NoCopy: true, Subpath: `admin/${SANDBOX}/envoy.yaml` } }
const envoyOf = (Subpath: string) => ({ ...GATEWAY_FILE, VolumeOptions: { NoCopy: true, Subpath } })
const endpoint = (ip: string, mac: string) => ({
  IPAMConfig: { IPv4Address: ip }, Links: null, Aliases: ['p9m-X-egress-1', 'egress'], DriverOpts: null, GwPriority: 0, NetworkID: '', EndpointID: '', Gateway: '',
  IPAddress: ip, MacAddress: mac, IPPrefixLen: 0, IPv6Gateway: '', GlobalIPv6Address: '', GlobalIPv6PrefixLen: 0, DNSNames: null,
})
/**
 * The gateway as compose (5.7.0, API 1.56) sent it for the service tests/egress-image.sh runs with docker run: one
 * create, both networks in it, no connect after. Recorded through a proxy, paths and addresses put in this test's terms.
 */
const gateway = (hostConfig: Record<string, unknown> = {}, more: Record<string, unknown> = {}) => ({
  Hostname: '', Domainname: '', User: '', AttachStdin: false, AttachStdout: true, AttachStderr: true, Tty: false, OpenStdin: false, StdinOnce: false,
  Env: ['VIP=10.213.0.1', 'OUT_IP=10.214.1.0', 'OUT_VIA=10.214.0.1', 'SB_IP=10.213.0.3'], Cmd: null, Image: EGRESS_IMAGE, Volumes: null, WorkingDir: '', Entrypoint: null,
  Labels: { ...SANDBOX_LABELS, 'com.docker.compose.service': 'egress', 'com.docker.compose.oneoff': 'False', 'sablier.enable': 'true', 'sablier.group': SANDBOX },
  HostConfig: {
    Mounts: [GATEWAY_FILE], ContainerIDFile: '', LogConfig: { Type: '', Config: null }, NetworkMode: `${SANDBOX}_default`, PortBindings: {},
    RestartPolicy: { Name: 'unless-stopped', MaximumRetryCount: 0 }, AutoRemove: false, VolumeDriver: '', VolumesFrom: null, ConsoleSize: [0, 0],
    CapAdd: ['CAP_NET_ADMIN', 'CAP_SETGID', 'CAP_SETUID'], CapDrop: ['ALL'], CgroupnsMode: '', Dns: null, DnsOptions: null, DnsSearch: null, ExtraHosts: [],
    GroupAdd: null, IpcMode: '', Cgroup: '', Links: null, OomScoreAdj: 0, PidMode: '', Privileged: false, PublishAllPorts: false, ReadonlyRootfs: true,
    SecurityOpt: ['no-new-privileges:true'], UTSMode: '', UsernsMode: '', ShmSize: 0, Sysctls: SYSCTLS, Isolation: '', CpuShares: 0, Memory: 0, NanoCpus: 0,
    CgroupParent: '', BlkioWeight: 0, BlkioWeightDevice: null, BlkioDeviceReadBps: null, BlkioDeviceWriteBps: null, BlkioDeviceReadIOps: null,
    BlkioDeviceWriteIOps: null, CpuPeriod: 0, CpuQuota: 0, CpuRealtimePeriod: 0, CpuRealtimeRuntime: 0, CpusetCpus: '', CpusetMems: '', Devices: null,
    DeviceCgroupRules: null, DeviceRequests: null, MemoryReservation: 0, MemorySwap: 0, MemorySwappiness: null, OomKillDisable: false, PidsLimit: null,
    Ulimits: null, CpuCount: 0, CpuPercent: 0, IOMaximumIOps: 0, IOMaximumBandwidth: 0, MaskedPaths: null, ReadonlyPaths: null,
    ...hostConfig,
  },
  NetworkingConfig: { EndpointsConfig: { [EGRESS_NETWORK]: endpoint('10.214.1.0', '02:42:0a:d6:01:00'), [`${SANDBOX}_default`]: endpoint('10.213.0.3', '02:42:0a:d5:00:03') } },
  ...more,
})
const onNets = (body: Record<string, unknown>, nets: string[], mode?: string) => ({
  ...body,
  HostConfig: { ...(body.HostConfig as object), ...(mode ? { NetworkMode: mode } : {}) },
  NetworkingConfig: { EndpointsConfig: Object.fromEntries(nets.map(n => [n, {}])) },
})

describe('p9m rules: the egress gateway', () => {
  const host = fakeHost()

  it('the gateway as compose sends it passes, its rights kept', async () => {
    const kept = await checkCreate(gateway(), host)
    expect(kept.HostConfig).toEqual({
      Mounts: [GATEWAY_FILE], LogConfig: {}, NetworkMode: `${SANDBOX}_default`, RestartPolicy: { Name: 'unless-stopped', MaximumRetryCount: 0 },
      CapAdd: ['CAP_NET_ADMIN', 'CAP_SETGID', 'CAP_SETUID'], CapDrop: ['ALL'], ReadonlyRootfs: true, SecurityOpt: ['no-new-privileges:true'], Sysctls: SYSCTLS,
    })
    expect(Object.keys((kept.NetworkingConfig as { EndpointsConfig: object }).EndpointsConfig)).toEqual([EGRESS_NETWORK, `${SANDBOX}_default`])
    // Compose may name either network in NetworkMode; capabilities and no-new-privileges as Docker reads them
    await checkCreate(gateway({ NetworkMode: EGRESS_NETWORK }), host)
    await checkCreate(gateway({ CapAdd: ['net_admin', 'SETUID', 'setgid'], SecurityOpt: ['no-new-privileges'], RestartPolicy: { Name: 'unless-stopped' } }), host)
  })

  const cases: [string, unknown, string][] = [
    // Not the gateway: what any other container gets
    ['another tag of the image', { ...gateway({ Mounts: null }), Image: 'ghcr.io/csakaszamok/p9m-egress:1.0.1' }, 'capability: HostConfig.CapAdd'],
    ['the image by another name', { ...gateway({ Mounts: null }), Image: 'ghcr.io/csakaszamok/p9m-egress@sha256:' + 'a'.repeat(64) }, 'capability: HostConfig.CapAdd'],
    ['another image', { ...gateway({ Mounts: null }), Image: 'ghcr.io/csakaszamok/foxglove:0.13.3-sysbox' }, 'capability: HostConfig.CapAdd'],
    ['a helper (no project) with the image', { ...gateway({ Mounts: null }), Labels: { 'p9m.helper': 'egress' } }, 'network: HostConfig.NetworkMode'],
    // Its capabilities: exactly the three
    ['a fourth capability', gateway({ CapAdd: ['NET_ADMIN', 'SETUID', 'SETGID', 'NET_RAW'] }), 'capability: HostConfig.CapAdd'],
    ['every capability', gateway({ CapAdd: ['ALL'] }), 'capability: HostConfig.CapAdd'],
    ['SYS_ADMIN', gateway({ CapAdd: ['SYS_ADMIN'] }), 'capability: HostConfig.CapAdd'],
    ['two of the three', gateway({ CapAdd: ['NET_ADMIN', 'SETUID'] }), 'capability: HostConfig.CapAdd'],
    ['the other capabilities kept', gateway({ CapDrop: [] }), 'gateway: HostConfig.CapDrop'],
    ['one more dropped (not its shape)', gateway({ CapDrop: ['ALL', 'NET_RAW'] }), 'gateway: HostConfig.CapDrop'],
    // Its command, user, and what would run with its rights
    ['an entrypoint of its own', gateway({}, { Entrypoint: ['sh'] }), 'not allowed: Entrypoint'],
    ['a command of its own', gateway({}, { Cmd: ['-c', 'id'] }), 'not allowed: Cmd'],
    ['a user', gateway({}, { User: 'root' }), 'not allowed: User'],
    ['user 0', gateway({}, { User: '0' }), 'not allowed: User'],
    ['a health check (a command run with its rights)', gateway({}, { Healthcheck: { Test: ['CMD-SHELL', 'id'] } }), 'not allowed: Healthcheck'],
    ['a working directory', gateway({}, { WorkingDir: '/tmp' }), 'not allowed: WorkingDir'],
    ['a stdin to attach to', gateway({}, { OpenStdin: true }), 'not allowed: OpenStdin'],
    ['stdin once', gateway({}, { StdinOnce: true }), 'not allowed: StdinOnce'],
    ['a terminal', gateway({}, { Tty: true }), 'not allowed: Tty'],
    ['attached stdin', gateway({}, { AttachStdin: true }), 'not allowed: AttachStdin'],
    ['a host name', gateway({}, { Hostname: 'x' }), 'not allowed: Hostname'],
    ['a stop signal', gateway({}, { StopSignal: 'SIGKILL' }), 'not allowed: StopSignal'],
    ['an init process', gateway({ Init: true }), 'not allowed: HostConfig.Init'],
    // Its environment: exactly its four addresses
    ['a variable its shell would run (BASH_ENV)', gateway({}, { Env: ['SB_IP=10.213.0.3', 'VIP=10.213.0.1', 'OUT_IP=10.214.1.0', 'OUT_VIA=10.214.0.1', 'BASH_ENV=/etc/p9m/envoy.yaml'] }), 'gateway: Env'],
    ['a library to preload', gateway({}, { Env: ['LD_PRELOAD=/etc/p9m/envoy.yaml'] }), 'gateway: Env'],
    ['an address that is not one', gateway({}, { Env: ['SB_IP=10.213.0.3\nx', 'VIP=10.213.0.1', 'OUT_IP=10.214.1.0', 'OUT_VIA=10.214.0.1'] }), 'gateway: Env'],
    ['one of the four missing', gateway({}, { Env: ['SB_IP=10.213.0.3', 'VIP=10.213.0.1', 'OUT_IP=10.214.1.0'] }), 'gateway: Env'],
    ['one of the four twice', gateway({}, { Env: ['SB_IP=10.213.0.3', 'SB_IP=10.213.0.4', 'VIP=10.213.0.1', 'OUT_IP=10.214.1.0', 'OUT_VIA=10.214.0.1'] }), 'gateway: Env'],
    ['no environment', gateway({}, { Env: null }), 'gateway: Env'],
    // Its files: its own envoy.yaml, read-only, and nothing else
    ['a bind, as 0.25 had it', gateway({ Mounts: null, Binds: ['/srv/p9m/opt/sandboxes/admin/p9m-X/envoy.yaml:/etc/p9m/envoy.yaml:ro'] }), 'not allowed: HostConfig.Binds'],
    ['a bind over its command beside it', gateway({ Binds: ['/srv/p9m/opt/sandboxes/admin/p9m-X/x:/usr/local/bin/p9m-egress:ro'] }), 'not allowed: HostConfig.Binds'],
    ['a file that is not read-only', gateway({ Mounts: [{ ...GATEWAY_FILE, ReadOnly: false }] }), `${MODE_RULE}: HostConfig.Mounts[0]`],
    ['another file as its envoy.yaml', gateway({ Mounts: [envoyOf('admin/p9m-X/x')] }), `${SUBPATH_RULE}: HostConfig.Mounts[0]`],
    ['another sandbox\'s envoy.yaml', gateway({ Mounts: [envoyOf('admin/p9m-Y/envoy.yaml')] }), `${SUBPATH_RULE}: HostConfig.Mounts[0]`],
    ['no envoy.yaml', gateway({ Mounts: null }), 'gateway: HostConfig.Mounts'],
    // The file is its project's: the working directory compose writes must be that project's own sandbox directory
    ...(['admin/p9m-Y', 'admin/p9m-X/inner', 'p9m-Y'] as const).map((dir): [string, unknown, string] => [`the working directory ${dir}, and its envoy.yaml`,
      gateway({ Mounts: [envoyOf(`${dir}/envoy.yaml`)] }, { Labels: { ...gateway().Labels, 'com.docker.compose.project.working_dir': `/opt/sandboxes/${dir}` } }), `${SUBPATH_RULE}: HostConfig.Mounts[0]`]),
    ['an anonymous volume (filled from the image, mountable elsewhere)', gateway({}, { Volumes: { '/usr/local/bin': {} } }), 'not allowed: Volumes'],
    ['a volume over its files', gateway({ Mounts: [{ Type: 'volume', Source: `${SANDBOX}_x`, Target: '/usr/local/bin' }] }), `${SUBPATH_RULE}: HostConfig.Mounts[0]`],
    ['a tmpfs', gateway({ Tmpfs: { '/etc/p9m': '' } }), 'not allowed: HostConfig.Tmpfs'],
    ['a device', gateway({ Devices: [{ PathOnHost: '/dev/kvm', PathInContainer: '/dev/kvm', CgroupPermissions: 'rwm' }] }), 'not allowed: HostConfig.Devices'],
    // The rest of its shape
    ['a writable root', gateway({ ReadonlyRootfs: false }), 'gateway: HostConfig.ReadonlyRootfs'],
    ['new privileges allowed', gateway({ SecurityOpt: [] }), 'gateway: HostConfig.SecurityOpt'],
    ['another security option', gateway({ SecurityOpt: ['no-new-privileges:true', 'label=disable'] }), 'gateway: HostConfig.SecurityOpt'],
    ['IP forwarding not off', gateway({ Sysctls: { 'net.ipv6.conf.all.disable_ipv6': '1' } }), 'gateway: HostConfig.Sysctls'],
    ['IPv6 not off', gateway({ Sysctls: { 'net.ipv4.ip_forward': '0' } }), 'gateway: HostConfig.Sysctls'],
    // Forwarding stays off: the gateway turns it on itself for its two devices once its rules are in (images/egress)
    ['IP forwarding on', gateway({ Sysctls: { ...SYSCTLS, 'net.ipv4.ip_forward': '1' } }), 'sysctl: HostConfig.Sysctls.net.ipv4.ip_forward'],
    ['IP forwarding as a number', gateway({ Sysctls: { ...SYSCTLS, 'net.ipv4.ip_forward': 0 } }), 'sysctl: HostConfig.Sysctls.net.ipv4.ip_forward'],
    ['a sysctl in place of one', gateway({ Sysctls: { 'net.ipv4.ip_forward': '0', 'net.ipv4.conf.all.forwarding': '0' } }), 'sysctl: HostConfig.Sysctls.net.ipv4.conf.all.forwarding'],
    // Its own rules see to the sources it takes; its shape stays the two
    ['reverse path filtering beside them', gateway({ Sysctls: { ...SYSCTLS, ...RP_FILTER } }), 'gateway: HostConfig.Sysctls'],
    ['reverse path filtering in place of them', gateway({ Sysctls: RP_FILTER }), 'sysctl: HostConfig.Sysctls.net.ipv4.conf.all.rp_filter'],
    ['no sysctls', gateway({ Sysctls: null }), 'gateway: HostConfig.Sysctls'],
    ['another restart policy', gateway({ RestartPolicy: { Name: 'always' } }), 'gateway: HostConfig.RestartPolicy'],
    ['retries counted', gateway({ RestartPolicy: { Name: 'unless-stopped', MaximumRetryCount: 3 } }), 'gateway: HostConfig.RestartPolicy'],
    ['no restart policy', gateway({ RestartPolicy: null }), 'gateway: HostConfig.RestartPolicy'],
    ['extra hosts', gateway({ ExtraHosts: ['egress.p9m:1.2.3.4'] }), 'not allowed: HostConfig.ExtraHosts'],
    ['a DNS server', gateway({ Dns: ['1.1.1.1'] }), 'not allowed: HostConfig.Dns'],
    ['a DNS search domain', gateway({ DnsSearch: ['x'] }), 'not allowed: HostConfig.DnsSearch'],
    ['a memory limit (not its shape)', gateway({ Memory: 1 << 30 }), 'not allowed: HostConfig.Memory'],
    ['a console size', gateway({ ConsoleSize: [10, 10] }), 'value: HostConfig.ConsoleSize'],
    ['a log driver that writes elsewhere', gateway({ LogConfig: { Type: 'syslog', Config: null } }), 'value: HostConfig.LogConfig.Type'],
    ['in Sysbox', gateway({ Runtime: 'sysbox-runc' }), 'value: HostConfig.Runtime'],
    ['in Kata', gateway({ Runtime: 'kata' }), 'value: HostConfig.Runtime'],
    ['on gVisor', gateway({ Runtime: 'gvisor' }), 'value: HostConfig.Runtime'],
    // Its networks: exactly its sandbox's and egress-net
    ['on traefik-net', onNets(gateway(), [`${SANDBOX}_default`, EGRESS_NETWORK, 'traefik-net']), 'network: NetworkingConfig.EndpointsConfig.traefik-net'],
    ['on Docker\'s bridge (a way out)', gateway({ NetworkMode: 'bridge' }), 'network: HostConfig.NetworkMode'],
    ['on another sandbox\'s network', onNets(gateway(), ['p9m-Y_default', EGRESS_NETWORK]), 'network: NetworkingConfig.EndpointsConfig.p9m-Y_default'],
    ['without egress-net', onNets(gateway(), [`${SANDBOX}_default`]), 'gateway: NetworkingConfig.EndpointsConfig'],
    ['without its sandbox\'s network', onNets(gateway(), [EGRESS_NETWORK], EGRESS_NETWORK), 'gateway: NetworkingConfig.EndpointsConfig'],
    ['NetworkMode not one of its two', gateway({ NetworkMode: 'p9m-Y_default' }), 'network: HostConfig.NetworkMode'],
  ]
  for (const [name, body, expected] of cases) {
    it(`refused: ${name}`, async () => { expect(await refusal(checkCreate(body, host))).toBe(expected) })
  }

  it('NET_ADMIN without the image: refused, as before (outside Kata)', async () => {
    expect(await refusal(checkCreate(sandbox({ CapAdd: ['NET_ADMIN'] }), host))).toBe('capability: HostConfig.CapAdd')
    expect(await refusal(checkCreate(helper('probe', { CapAdd: ['NET_ADMIN'] }), host))).toBe('capability: HostConfig.CapAdd')
    await checkCreate(sandbox({ Runtime: 'kata', CapAdd: ['NET_ADMIN'] }), host)
  })

  it('egress-net is the gateway\'s only: refused for a sandbox, frps, socat, a helper', async () => {
    for (const [what, body] of [['sandbox', sandbox()], ['frps', beside('frps')], ['socat', beside('socat')], ['helper', helper('probe')]] as [string, Record<string, unknown>][]) {
      expect(await refusal(checkCreate(onNets(body, [EGRESS_NETWORK]), host)), what).toBe(`network: NetworkingConfig.EndpointsConfig.${EGRESS_NETWORK}`)
      expect(await refusal(checkCreate(onNets(body, [], EGRESS_NETWORK), host)), what).toBe('network: HostConfig.NetworkMode')
      // By its id too
      expect(await refusal(checkCreate(onNets(body, ['n4']), host)), what).toBe('network: NetworkingConfig.EndpointsConfig.n4')
    }
  })

  it('an egress-net that is not Purgatorium\'s own is no egress-net', async () => {
    const foreign = fakeHost({ network: async name => (name === EGRESS_NETWORK ? { id: 'n9', name, labels: { 'com.docker.compose.project': 'nextcloud' } } : fakeHost().network(name)) })
    expect(await refusal(checkCreate(gateway(), foreign))).toBe(`network: NetworkingConfig.EndpointsConfig.${EGRESS_NETWORK}`)
  })

  it('sysctls: IP forwarding off, IPv6 off and strict reverse path filtering, on any container; nothing else', async () => {
    expect((await checkCreate(sandbox({ Sysctls: SYSCTLS }), host)).HostConfig).toMatchObject({ Sysctls: SYSCTLS })
    await checkCreate(helper('nudge', { Sysctls: { 'net.ipv4.ip_forward': '0' } }, runs(helperCommand('nudge'))), host)
    await checkCreate(sandbox({ Sysctls: { 'net.ipv6.conf.all.disable_ipv6': '1' } }), host)
    const guarded = { 'net.ipv4.ip_forward': '0', ...RP_FILTER }
    for (const service of ['frps', 'socat'] as const) expect((await checkCreate(beside(service, { Sysctls: guarded }), host)).HostConfig, service).toMatchObject({ Sysctls: guarded })
    // Off, loose, as a number, for one interface, or a neighbour of theirs: nothing but the two as they are
    for (const [key, value] of [['all', '0'], ['all', '2'], ['default', '0'], ['default', '2'], ['all', 1], ['all', '1 '], ['eth0', '1']] as const) {
      expect(await refusal(checkCreate(sandbox({ Sysctls: { [`net.ipv4.conf.${key}.rp_filter`]: value } }), host)), `${key}=${value}`).toBe(`sysctl: HostConfig.Sysctls.net.ipv4.conf.${key}.rp_filter`)
    }
    expect(await refusal(checkCreate(sandbox({ Sysctls: { 'net.ipv4.conf.all.accept_local': '1' } }), host))).toBe('sysctl: HostConfig.Sysctls.net.ipv4.conf.all.accept_local')
    expect(await refusal(checkCreate(sandbox({ Sysctls: { 'net.ipv4.ip_forward': '1' } }), host))).toBe('sysctl: HostConfig.Sysctls.net.ipv4.ip_forward')
    expect(await refusal(checkCreate(sandbox({ Sysctls: { 'net.ipv6.conf.all.disable_ipv6': '0' } }), host))).toBe('sysctl: HostConfig.Sysctls.net.ipv6.conf.all.disable_ipv6')
    expect(await refusal(checkCreate(sandbox({ Sysctls: { 'net.ipv4.ip_forward': 0 } }), host))).toBe('sysctl: HostConfig.Sysctls.net.ipv4.ip_forward')
    expect(await refusal(checkCreate(sandbox({ Sysctls: { ...SYSCTLS, 'net.ipv4.conf.all.route_localnet': '1' } }), host))).toBe('sysctl: HostConfig.Sysctls.net.ipv4.conf.all.route_localnet')
    expect(await refusal(checkCreate(sandbox({ Sysctls: { toString: '0' } }), host))).toBe('sysctl: HostConfig.Sysctls.toString')
    expect(await refusal(checkCreate(sandbox({ Sysctls: ['net.ipv4.ip_forward=0'] }), host))).toBe('shape: HostConfig.Sysctls')
  })

  it("a container's place on its own sandbox's network: strict reverse path filtering there, and no other option; the gateway's and traefik-net take none", async () => {
    const own = `${SANDBOX}_default`, strict = { 'com.docker.network.endpoint.sysctls': 'net.ipv4.conf.IFNAME.rp_filter=1' }
    const on = (net: string, DriverOpts: unknown) => beside('socat', {}, { NetworkingConfig: { EndpointsConfig: { [own]: {}, [net]: { DriverOpts } } } })
    expect((await checkCreate(on(own, strict), host)).NetworkingConfig).toEqual({ EndpointsConfig: { [own]: { DriverOpts: strict } } })
    for (const nothing of [null, {}]) expect((await checkCreate(on(own, nothing), host)).NetworkingConfig).toEqual({ EndpointsConfig: { [own]: {} } })
    const key = 'com.docker.network.endpoint.sysctls', at = `NetworkingConfig.EndpointsConfig.${own}.DriverOpts`
    for (const value of ['net.ipv4.conf.IFNAME.rp_filter=2', 'net.ipv4.conf.IFNAME.rp_filter=1,net.ipv4.conf.IFNAME.forwarding=1', 'net.ipv4.conf.eth0.rp_filter=1', '', 1]) {
      expect(await refusal(checkCreate(on(own, { [key]: value }), host)), String(value)).toBe(`not allowed: ${at}`)
    }
    expect(await refusal(checkCreate(on(own, { ...strict, 'com.docker.network.endpoint.ifname': 'eth9' }), host))).toBe(`not allowed: ${at}`)
    expect(await refusal(checkCreate(on(own, [strict]), host))).toBe(`not allowed: ${at}`)
    expect(await refusal(checkCreate(on(TRAEFIK_NET, strict), host))).toBe(`not allowed: NetworkingConfig.EndpointsConfig.${TRAEFIK_NET}.DriverOpts`)
    // Nor Docker's own networks, nor a helper anywhere
    for (const net of ['bridge', 'default']) {
      expect(await refusal(checkCreate(on(net, strict), host)), net).toBe(`not allowed: NetworkingConfig.EndpointsConfig.${net}.DriverOpts`)
      expect(await refusal(checkCreate(helper('volumes', {}, { NetworkingConfig: { EndpointsConfig: { [net]: { DriverOpts: strict } } } }), host)), net).toMatch(/DriverOpts$/)
    }
    const guarded = gateway() as unknown as { NetworkingConfig: { EndpointsConfig: Record<string, Record<string, unknown>> } }
    guarded.NetworkingConfig.EndpointsConfig[own].DriverOpts = strict
    expect(await refusal(checkCreate(guarded, host))).toBe(`not allowed: ${at}`)
  })

  it('networks: an internal macvlan without a parent; a bridge whose one option is inhibit_ipv4', async () => {
    const labels = { 'com.docker.compose.project': SANDBOX }
    const net = (more: Record<string, unknown>) => checkNetworkCreate({ Name: `${SANDBOX}_default`, Labels: labels, IPAM: { Config: [{ Subnet: '10.213.4.16/28', IPRange: '10.213.4.24/29', Gateway: '10.213.4.17' }] }, ...more }, host)
    const inhibit = { 'com.docker.network.bridge.inhibit_ipv4': 'true' }
    expect(await net({ Driver: 'macvlan', Internal: true })).toMatchObject({ Driver: 'macvlan', Internal: true })
    // As compose sends it: what is unset comes as null, {}, false
    expect(await net({ Driver: 'macvlan', Internal: true, Options: {}, EnableIPv6: false, Attachable: false, Ingress: false, ConfigOnly: false, ConfigFrom: null, Scope: '' })).not.toHaveProperty('Options')
    await net({ Driver: 'macvlan', Internal: true, Options: null })
    expect(await net({ Driver: 'bridge', Options: inhibit })).toMatchObject({ Options: inhibit })
    await net({ Options: inhibit, Internal: true })
    expect(await refusal(net({ Driver: 'macvlan' }))).toBe('macvlan: Internal')
    expect(await refusal(net({ Driver: 'macvlan', Internal: false }))).toBe('macvlan: Internal')
    expect(await refusal(net({ Driver: 'macvlan', Internal: true, Options: { parent: 'eth0' } }))).toBe('value: Options.parent')
    expect(await refusal(net({ Driver: 'macvlan', Internal: true, Options: inhibit }))).toBe('macvlan: Options')
    expect(await refusal(net({ Driver: 'macvlan', Internal: true, EnableIPv6: true }))).toBe('not allowed: EnableIPv6')
    expect(await refusal(net({ Options: { 'com.docker.network.bridge.inhibit_ipv4': 'false' } }))).toBe('value: Options.com.docker.network.bridge.inhibit_ipv4')
    expect(await refusal(net({ Options: { ...inhibit, 'com.docker.network.bridge.enable_ip_masquerade': 'false' } }))).toBe('value: Options.com.docker.network.bridge.enable_ip_masquerade')
    expect(await refusal(net({ Options: ['x'] }))).toBe('shape: Options')
    expect(await refusal(net({ Driver: 'ipvlan', Internal: true }))).toBe('value: Driver')
    expect(await refusal(net({ Driver: 'host' }))).toBe('value: Driver')
  })

  it('egress-net is never made through the filter', async () => {
    const labels = { 'com.docker.compose.project': SANDBOX }
    expect(await refusal(checkNetworkCreate({ Name: EGRESS_NETWORK, Labels: labels }, host))).toBe('whose: Name')
    expect(await refusal(checkNetworkCreate({ Name: EGRESS_NETWORK, Labels: labels, Driver: 'macvlan', Internal: true }, host))).toBe('whose: Name')
  })
})

describe('p9m rules: whose is it', () => {
  const host = fakeHost()

  it('a container: a sandbox\'s by where compose says its project lives, or a helper', async () => {
    expect(await containerIsOurs(SANDBOX_LABELS, host)).toBe(true)
    expect(await containerIsOurs({ 'p9m.helper': 'restic' }, host)).toBe(true)
    // Without the prefix it is no sandbox, wherever it says it lives
    expect(await containerIsOurs({ 'com.docker.compose.project': 'nextcloud', 'com.docker.compose.project.working_dir': '/opt/sandboxes/admin/nextcloud' }, host)).toBe(false)
    expect(await containerIsOurs({}, host)).toBe(false)
    expect(await containerIsOurs({ 'com.docker.compose.project': 'p9m-prod', 'com.docker.compose.project.working_dir': '/srv/p9m-prod' }, host)).toBe(false)
    // Purgatorium's own stack, even if it were installed inside the sandboxes folder
    expect(await containerIsOurs({ 'com.docker.compose.project': 'p9m-prod', 'com.docker.compose.project.working_dir': '/opt/sandboxes/p9m-prod' }, fakeHost({ ownProject: async () => 'p9m-prod' }))).toBe(false)
    // Brought up by hand on the host (docs/archive.md of an earlier release): compose writes the host's folder
    const at = (dir: string, project = SANDBOX) => containerIsOurs({ ...SANDBOX_LABELS, 'com.docker.compose.project': project, 'com.docker.compose.project.working_dir': dir }, host)
    expect(await at(`/srv/p9m/opt/sandboxes/admin/${SANDBOX}`)).toBe(true)
    for (const dir of ['/srv/p9m/opt/sandboxes', '/srv/p9m/opt/sandboxes2/a', '/srv/p9m/opt/sandboxes/../../x', '/opt/sandboxes/../x', 'srv/p9m/opt/sandboxes/a']) expect(await at(dir), dir).toBe(false)
    expect(await at('/srv/p9m/opt/sandboxes/admin/nextcloud', 'nextcloud')).toBe(false)
    expect(await containerIsOurs({ ...SANDBOX_LABELS, 'com.docker.compose.project.working_dir': `/srv/p9m/opt/sandboxes/admin/${SANDBOX}` }, fakeHost({ hostSandboxesDir: async () => null }))).toBe(false)
    // Docker Desktop: what compose on Windows writes, and the same folder as Docker names it
    const desktop = fakeHost({ hostSandboxesDir: async () => '/run/desktop/mnt/host/c/p9m/opt/sandboxes' })
    expect(await containerIsOurs({ ...SANDBOX_LABELS, 'com.docker.compose.project.working_dir': `C:\\p9m\\opt\\sandboxes\\admin\\${SANDBOX}` }, desktop)).toBe(true)
    // A foreign container cannot pose as a helper by also naming a project
    expect(await containerIsOurs({ 'p9m.helper': 'x', 'com.docker.compose.project': 'nextcloud', 'com.docker.compose.project.working_dir': '/srv/nextcloud' }, host)).toBe(false)
    expect(await containerIsOurs({ 'com.docker.compose.project': 'p9m-x', 'com.docker.compose.project.working_dir': '/opt/sandboxes2/p9m-x' }, host)).toBe(false)
    expect(await inOwnStack({ 'com.docker.compose.project': 'p9m' }, host)).toBe(true)
    expect(await inOwnStack(SANDBOX_LABELS, host)).toBe(false)
    expect(await inOwnStack({}, host)).toBe(false)
  })

  it('a volume and a network', async () => {
    expect(await volumeIsOurs(`${SANDBOX}_x`, { 'com.docker.compose.project': SANDBOX }, host)).toBe(true)
    expect(await volumeIsOurs('p9m-restic-cache', {}, host)).toBe(true)
    // An anonymous volume (compose names it again when it recreates a container): only one a container of ours holds,
    // and no container of anyone else. Every image with a VOLUME line makes such a volume, for anyone on the host
    const users = (...labels: Labels[]) => fakeHost({ volumeUsers: async () => labels.map(l => ({ labels: l, image: 'x' })) })
    expect(await volumeIsOurs('a'.repeat(64), {}, users(SANDBOX_LABELS))).toBe(true)
    // One the egress gateway holds (filled from its image) is never mounted elsewhere: it would change the gateway's
    // command
    const gatewayHolds = fakeHost({ volumeUsers: async () => [{ labels: SANDBOX_LABELS, image: 'x' }, { labels: SANDBOX_LABELS, image: EGRESS_IMAGE }] })
    expect(await volumeIsOurs('a'.repeat(64), {}, gatewayHolds)).toBe(false)
    expect(await refusal(checkCreate(helper('probe', { Binds: [`${'a'.repeat(64)}:/x:rw`] }), gatewayHolds))).toBe('volume: HostConfig.Binds[0]')
    expect(await volumeIsOurs('a'.repeat(64), { 'com.docker.volume.anonymous': '' }, users(SANDBOX_LABELS, { 'p9m.helper': 'disk-free' }))).toBe(true)
    expect(await volumeIsOurs('a'.repeat(64), { 'com.docker.volume.anonymous': '' }, users())).toBe(false)
    expect(await volumeIsOurs('a'.repeat(64), {}, users({ 'com.docker.compose.project': 'nextcloud', 'com.docker.compose.project.working_dir': '/srv/nextcloud' }))).toBe(false)
    expect(await volumeIsOurs('a'.repeat(64), {}, users(SANDBOX_LABELS, {}))).toBe(false)
    expect(await volumeIsOurs('a'.repeat(64), {}, users({ 'com.docker.compose.project': 'p9m', 'com.docker.compose.project.working_dir': '/srv/p9m' }))).toBe(false)
    expect(await volumeIsOurs('nextcloud_data', { 'com.docker.compose.project': 'nextcloud' }, host)).toBe(false)
    // Named like a sandbox's, but its label says whose it is
    expect(await volumeIsOurs(`${SANDBOX}_x`, { 'com.docker.compose.project': 'nextcloud' }, host)).toBe(false)
    expect(await volumeIsOurs('mydata', {}, host)).toBe(false)
    expect(await networkIsOurs({ 'com.docker.compose.project': SANDBOX }, host)).toBe(true)
    expect(await networkIsOurs({ 'com.docker.compose.project': 'p9m' }, host)).toBe(false)
    expect(await networkIsOurs({}, host)).toBe(false)
  })
})

describe('p9m rules: the calls', () => {
  const name = (method: string, url: string) => { try { return routeOf(method, url).route.name } catch (err) { return err instanceof Refused ? `${err.rule}: ${err.field}` : String(err) } }

  it('calls Purgatorium never makes are refused', () => {
    for (const [method, url] of [
      ['POST', '/build'], ['POST', '/commit'], ['POST', '/images/load'], ['DELETE', '/images/alpine'], ['POST', '/images/alpine/tag'], ['POST', '/images/alpine/push'],
      ['POST', '/containers/prune'], ['POST', '/volumes/prune'], ['POST', '/networks/prune'], ['POST', '/images/prune'], ['POST', '/system/prune'],
      ['PUT', '/containers/abc/archive'], ['GET', '/containers/abc/archive'], ['GET', '/containers/abc/export'], ['GET', '/containers/abc/changes'],
      ['GET', '/events'], ['POST', '/session'], ['POST', '/grpc'], ['GET', '/plugins'], ['POST', '/swarm/init'], ['GET', '/secrets'], ['GET', '/configs'],
      ['POST', '/containers/abc/pause'], ['GET', '/containers/abc/top'], ['POST', '/auth'], ['GET', '/system/df'], ['GET', '/images/json'],
    ]) expect(name(method, url), `${method} ${url}`).toMatch(/^call: /)
  })

  it('a path Docker would read as another call is refused', () => {
    expect(name('GET', '/images/../containers/abc/json')).toBe('path: path')
    expect(name('GET', '/containers/./abc/json')).toBe('path: path')
    expect(name('GET', '/containers//abc/json')).toBe('path: path')
    expect(name('GET', '/containers/%2e%2e/version')).toBe('path: path')
    expect(name('GET', '/containers/../version')).toBe('path: path')
    expect(name('GET', 'containers/json')).toBe('path: path')
    expect(name('GET', '/containers/a b/json')).toMatch(/^call: /)
  })

  it('calls Purgatorium never makes: a container\'s resize, a network\'s disconnect', () => {
    for (const url of ['/containers/abc/resize', '/networks/n/disconnect']) expect(name('POST', url)).toBe(`call: POST ${url}`)
    expect(name('POST', '/containers/abc/kill?signal=TERM')).toBe('/containers/{id}/kill')
    expect(name('POST', '/containers/abc/kill?x=1')).toBe('query: x')
  })

  it('a query parameter that is not listed is refused', () => {
    expect(name('POST', '/images/create?fromImage=alpine&tag=3')).toBe('/images/create')
    expect(name('POST', '/images/create?fromSrc=http://x/y.tar')).toBe('query: fromSrc')
    expect(name('POST', '/images/create?fromImage=a&fromSrc=-')).toBe('query: fromSrc')
    expect(name('POST', '/containers/abc/start?checkpoint=x')).toBe('query: checkpoint')
    expect(name('DELETE', '/containers/abc?link=1')).toBe('query: link')
  })

  it('dockerode\'s create repeats its body in the query: only the name goes on', () => {
    const found = routeOf('POST', '/containers/create?name=x&HostConfig=%5Bobject+Object%5D&Image=y&Privileged=true')
    expect(found.query.toString()).toBe('name=x')
  })

  it('the id, and what follows it', () => {
    const found = routeOf('POST', '/v1.54/containers/p9m-abc-frps/stop?t=20')
    expect(found.route).toMatchObject({ name: '/containers/{id}/stop', target: 'container', id: 'p9m-abc-frps', rest: '/stop' })
    expect(found.query.toString()).toBe('t=20')
    expect(routeOf('DELETE', '/volumes/p9m-abc_data').route).toMatchObject({ target: 'volume', id: 'p9m-abc_data', rest: '', removes: true })
    expect(routeOf('POST', '/exec/abc/start').route).toMatchObject({ target: 'exec', upgrade: true })
    expect(routeOf('GET', '/images/ghcr.io/a/b:1.2@sha256:abc/json?manifests=1').route.name).toBe('/images/{ref}/json')
  })
})

describe('p9m rules: which container a command, an attach and a rename are for', () => {
  const of = (service?: string, more: Labels = {}): Labels => ({ 'com.docker.compose.project': 'p9m-X', ...(service === undefined ? {} : { 'com.docker.compose.service': service }), ...more })

  it('a command: the sandbox\'s own container only', () => {
    expect(mayExec(of('sandbox'))).toBe(true)
    for (const service of ['frps', 'socat', 'dns', 'egress', 'Sandbox', '', undefined]) expect(mayExec(of(service)), service).toBe(false)
    expect(mayExec({ 'p9m.helper': 'restic' })).toBe(false)
    expect(mayExec({ 'com.docker.compose.service': 'sandbox' })).toBe(false)
    for (const kind of ['restic', '']) expect(mayExec(of('sandbox', { 'p9m.helper': kind }))).toBe(false)
  })

  it('an attach: a helper only', () => {
    expect(mayAttach({ 'p9m.helper': 'restic' })).toBe(true)
    for (const labels of [{}, { 'p9m.helper': '' }, of('sandbox'), of('frps'), of('sandbox', { 'p9m.helper': 'restic' })]) expect(mayAttach(labels)).toBe(false)
  })

  it('the gateway\'s commands: by its service too, whatever its image\'s tag; never in a helper', () => {
    expect(takesGatewayCommands(of(GATEWAY_SERVICE), 'ghcr.io/csakaszamok/p9m-egress:0.1.0')).toBe(true)
    expect(takesGatewayCommands(of('sandbox'), EGRESS_IMAGE)).toBe(true)
    expect(takesGatewayCommands(of('sandbox'), 'x')).toBe(false)
    expect(takesGatewayCommands({ 'p9m.helper': 'egress', 'com.docker.compose.service': GATEWAY_SERVICE }, EGRESS_IMAGE)).toBe(false)
  })

  it('a rename: compose\'s name for one it makes anew, or the container\'s own', () => {
    for (const name of ['0123456789ab_p9m-X', 'p9m-X']) expect(mayRename(of('sandbox'), name), name).toBe(true)
    for (const name of ['p9m-X-frps', 'p9m-X-frps-1', '0123456789ab_p9m-X-frps', '0123456789ab_p9m-X-frps-1']) expect(mayRename(of('frps'), name), name).toBe(true)
    // The bare project is the sandbox's own name only
    for (const name of ['traefik', '0123456789ab_traefik', '0123456789ab_p9m-X-socat', '0123456789ab_0123456789ab_p9m-X-frps', '0123456789a_p9m-X-frps', 'p9m-X', 'p9m-Y', 'p9m-X-socat', 'p9m-X-frps-x', '', '0123456789ab_', '0123456789AB_x', '0123456789ab_../x', '0123456789ab_x\n', '/p9m-X']) expect(mayRename(of('frps'), name), String(name)).toBe(false)
    expect(mayRename({ 'p9m.helper': 'restic' }, '0123456789ab_x')).toBe(false)
  })

  it('a connect: a sandbox\'s container, to its own project\'s network or traefik-net', () => {
    const own = { name: 'p9m-X_default', labels: { 'com.docker.compose.project': 'p9m-X' } }, traefik = { name: 'traefik-net', labels: {} }
    for (const network of [own, traefik]) {
      expect(mayConnect(of('frps'), 'x', network)).toBe(true)
      expect(mayConnect(of('socat'), 'x', network)).toBe(true)
      expect(mayConnect(of('dns'), 'x', network), 'only frps and socat are on traefik-net').toBe(network === own)
      for (const [labels, image] of [[of('sandbox'), EGRESS_IMAGE], [of(GATEWAY_SERVICE), 'x'], [{ 'p9m.helper': 'restic' }, 'x'], [of('frps', { 'p9m.helper': 'restic' }), 'x']] as [Labels, string][]) expect(mayConnect(labels, image, network)).toBe(false)
    }
    expect(mayConnect(of('frps'), 'x', { name: 'p9m-Y_default', labels: { 'com.docker.compose.project': 'p9m-Y' } })).toBe(false)
    expect(mayConnect(of('frps'), 'x', { name: EGRESS_NETWORK, labels: { 'com.docker.compose.project': 'p9m' } })).toBe(false)
  })

  it('a create\'s name: a project\'s container has one of its own; a helper none, but restic\'s', async () => {
    expect(mayCreateAs(of('frps'), ['p9m-X-frps'])).toBe(true)
    for (const names of [[], [''], ['traefik'], ['p9m-X-frps', 'traefik']]) expect(mayCreateAs(of('frps'), names), names.join()).toBe(false)
    // Labelled as both: a project's container
    expect(mayCreateAs(of('sandbox', { 'p9m.helper': 'restic' }), ['p9m-restic-0123456789ab'])).toBe(false)
    for (const kind of ['restic', 'nudge', 'clone']) expect(mayCreateAs({ 'p9m.helper': kind }, []), kind).toBe(true)
    expect(mayCreateAs({ 'p9m.helper': 'nudge' }, ['p9m-restic-0123456789ab'])).toBe(false)
    for (const name of ['traefik', 'p9m-restic-1', 'p9m-restic-0123456789abc', 'p9m-restic-0123456789AB', 'p9m-restic-0123456789ab\n', '']) expect(mayCreateAs({ 'p9m.helper': 'restic' }, [name]), name).toBe(false)
    // The name restic is really given
    const runs: string[][] = []
    const r = restic({ repository: '/srv/backup', password: 'x', env: {} } as unknown as Parameters<typeof restic>[0], async args => { runs.push(args); return { code: 0, stdout: '[]', stderr: '', tooLong: false } })
    await r.snapshots({}).catch(() => {})
    const named = runs.filter(a => a[0] === 'run').map(a => a[a.indexOf('--name') + 1])
    expect(named.length).toBeGreaterThan(0)
    for (const name of named) expect(mayCreateAs({ 'p9m.helper': 'restic' }, [name]), name).toBe(true)
  })

  // Every place that starts a helper: a new name has to be known to mayCreateAs
  it('no helper but restic and the holder is started with a name', () => {
    const root = path.join(__dirname, '../../..')
    const starts: string[] = [], named: string[] = []
    for (const dir of ['services', 'routes', 'scripts']) for (const f of fs.readdirSync(path.join(root, dir), { recursive: true }) as string[]) {
      if (!/\.(ts|mjs)$/.test(f)) continue
      const file = `${dir}/${f.replace(/\\/g, '/')}`, text = fs.readFileSync(path.join(root, file), 'utf8')
      if (file.startsWith('services/dockerFilter/')) continue
      if (/'--name'/.test(text)) named.push(file)
      for (const m of text.matchAll(/\.createContainer\(\{[\s\S]*?\n\s*\}\)/g)) { starts.push(file); if (/\bname\s*[:,]/i.test(m[0])) named.push(file) }
    }
    expect(starts.sort()).toEqual(['services/diskFree.ts', 'services/diskSampler.ts', 'services/qemuHost.ts'])
    // The holder of a VM's volumes: `-holder` is no sandbox's name (COMPANION), and docker-filter lets it through in one shape only
    expect(named).toEqual(['services/backup/restic.ts', 'services/executor/systemBase.ts'])
  })

  it('every shipped runtime: its sandbox takes commands, and compose may make each container, anew too, and name it back', () => {
    const dir = path.join(__dirname, '../../../runtimes')
    for (const file of fs.readdirSync(dir)) {
      const { services } = loadRuntime(path.basename(file, '.yaml'), dir).docker_compose as { services: Record<string, { container_name: string }> }
      expect(Object.keys(services).filter(s => mayExec(of(s))), file).toEqual(['sandbox'])
      for (const [service, { container_name }] of Object.entries(services)) {
        const own = container_name.replace('${name}', 'p9m-X')
        // As compose gives them: container_name, its own when a runtime sets none, and either while it is made anew
        for (const name of [own, `p9m-X-${service}-1`]) for (const given of [name, `0123456789ab_${name}`]) {
          expect(mayCreateAs(of(service), [given]), `${file} ${service} ${given}`).toBe(true)
          expect(mayRename(of(service), given), `${file} ${service} ${given}`).toBe(true)
        }
      }
      // The gateway's (services/egress/compose.ts)
      expect(mayCreateAs(of(GATEWAY_SERVICE), [`p9m-X-${GATEWAY_SERVICE}`])).toBe(true)
    }
  })
})

describe('p9m rules: paths and binds as text', () => {
  it('hostPath', () => {
    expect(hostPath('/srv/x/')).toBe('/srv/x')
    expect(hostPath('/')).toBe('/')
    expect(hostPath('C:\\Users\\x')).toBe('c:/Users/x')
    for (const bad of ['relative', '/a/../b', '/a/./b', '/a//b', '/a\nb', '', 5, null]) expect(hostPath(bad), String(bad)).toBeNull()
  })

  it('parseBind', () => {
    expect(parseBind('/a:/b:ro')).toEqual({ source: '/a', target: '/b', options: ['ro'] })
    expect(parseBind('vol:/b')).toEqual({ source: 'vol', target: '/b', options: [] })
    expect(parseBind('C:\\a:/b:rw')).toEqual({ source: 'C:\\a', target: '/b', options: ['rw'] })
    expect(parseBind('C:/a:/b')).toEqual({ source: 'C:/a', target: '/b', options: [] })
    expect(parseBind('/a')).toBeNull()
    expect(parseBind('/a:/b:ro:extra')).toBeNull()
    expect(parseBind(7)).toBeNull()
  })

  it('the backup image is the one Purgatorium runs', () => { expect(RESTIC_IMAGE).toBe(RESTIC_IMAGE_USED) })
})

describe('routeOf: what follows the id', () => {
  it('is cut after the id itself, also when the id is a piece of the word before it', () => {
    expect(routeOf('POST', '/containers/c/stop').route.rest).toBe('/stop')
    expect(routeOf('POST', '/v1.44/containers/containers/stop').route.rest).toBe('/stop')
    expect(routeOf('DELETE', '/volumes/v').route.rest).toBe('')
    expect(routeOf('POST', '/exec/e/start').route.rest).toBe('/start')
    expect(routeOf('POST', '/containers/p9m-abc/stop').route).toMatchObject({ id: 'p9m-abc', rest: '/stop' })
  })
})
