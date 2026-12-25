/**
 * What compose asks Docker for from a sandbox's file: the bodies of its containers, networks and volumes, from the output
 * of `docker compose config --format json`. So docker-filter's own rules can judge them before anything of the sandbox is
 * taken down (services/executor/wouldBeRefused.ts). Held to what Compose was recorded sending by tests/services/composeBodies.test.ts.
 *
 * A setting that is not listed here is never passed over: UnknownSetting, and the sandbox is left as it is.
 */
import { isEmpty, isObj, PROJECT, SERVICE, type Labels, type Obj } from './dockerFilter/refused'

export class UnknownSetting extends Error {
  constructor(readonly at: string) { super(`its docker-compose.yml sets ${at}, which Purgatorium does not know in a sandbox`) }
}

export interface CreateBody extends Obj { Image: string; Labels: Labels; HostConfig: Obj; NetworkingConfig: { EndpointsConfig: Record<string, Obj & { Aliases: string[] }> } }
export interface Asked {
  containers: { service: string; name: string; body: CreateBody }[]
  /** Not the external ones: compose makes none of those */
  networks: Obj[]
  volumes: Obj[]
}

const mapOf = (v: unknown): Obj => (isObj(v) ? v : {})
const listOf = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])

/** `config` writes every $ as $$, so that its output is a compose file again */
function unescaped(v: unknown): unknown {
  if (typeof v === 'string') return v.replace(/\$\$/g, '$')
  if (Array.isArray(v)) return v.map(unescaped)
  return isObj(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k.replace(/\$\$/g, '$'), unescaped(x)])) : v
}

const UNITS: Record<string, number> = { h: 3600e9, m: 60e9, s: 1e9, ms: 1e6, us: 1e3, 'µs': 1e3, ns: 1 }
/** "1m0s" in ns, as Docker takes it */
export const nanoseconds = (v: unknown): number =>
  Math.round([...String(v).matchAll(/([\d.]+)(ms|us|µs|ns|h|m|s)/g)].reduce((sum, [, n, unit]) => sum + Number(n) * UNITS[unit], 0))

const same = (key: string) => (v: unknown): Obj => ({ [key]: v })
const asNumber = (key: string) => (v: unknown): Obj => ({ [key]: Number(v) })
const asTexts = (v: unknown): Record<string, string> => Object.fromEntries(Object.entries(mapOf(v)).map(([k, x]) => [k, x === null ? '' : String(x)]))
/** host, container:<id>, service:<name>, …: none is a sandbox's, and the filter says so of the name */
const pair = (text: string, by: string): [string, string] => { const at = text.indexOf(by); return at < 0 ? [text, ''] : [text.slice(0, at), text.slice(at + by.length)] }

function healthcheck(v: unknown, at: string): Obj {
  const { test, interval, timeout, retries, start_period, start_interval, disable, ...rest } = mapOf(v)
  known(rest, at)
  if (disable) return { Test: ['NONE'] }
  return {
    Test: typeof test === 'string' ? ['CMD-SHELL', test] : test,
    ...(interval === undefined ? {} : { Interval: nanoseconds(interval) }), ...(timeout === undefined ? {} : { Timeout: nanoseconds(timeout) }),
    ...(start_period === undefined ? {} : { StartPeriod: nanoseconds(start_period) }), ...(start_interval === undefined ? {} : { StartInterval: nanoseconds(start_interval) }),
    ...(retries === undefined ? {} : { Retries: Number(retries) }),
  }
}

function known(rest: Obj, at: string): void {
  for (const [key, v] of Object.entries(rest)) if (!key.startsWith('x-') && !isEmpty(v)) throw new UnknownSetting(`${at}.${key}`)
}

type Part = (v: unknown, at: string) => Obj
/** The container's own fields */
const TOP: Record<string, Part> = {
  image: same('Image'), hostname: same('Hostname'), domainname: same('Domainname'), user: same('User'), working_dir: same('WorkingDir'),
  command: same('Cmd'), entrypoint: same('Entrypoint'), tty: same('Tty'), stdin_open: same('OpenStdin'), stop_signal: same('StopSignal'),
  stop_grace_period: v => ({ StopTimeout: Math.floor(nanoseconds(v) / 1e9) }), mac_address: same('MacAddress'),
  environment: v => ({ Env: Object.entries(mapOf(v)).map(([k, x]) => (x === null ? k : `${k}=${String(x)}`)) }),
  healthcheck: (v, at) => ({ Healthcheck: healthcheck(v, at) }),
  expose: v => ({ ExposedPorts: Object.fromEntries(listOf(v).map(p => [String(p).includes('/') ? String(p) : `${String(p)}/tcp`, {}])) }),
}
/** Those of its HostConfig */
const HOST: Record<string, Part> = {
  cpus: v => ({ NanoCpus: Math.round(Number(v) * 1e9) }), mem_limit: asNumber('Memory'), memswap_limit: asNumber('MemorySwap'), mem_reservation: asNumber('MemoryReservation'),
  mem_swappiness: asNumber('MemorySwappiness'), pids_limit: asNumber('PidsLimit'), shm_size: asNumber('ShmSize'), cpu_shares: asNumber('CpuShares'), cpu_period: asNumber('CpuPeriod'),
  cpu_quota: asNumber('CpuQuota'), cpuset: same('CpusetCpus'), oom_score_adj: asNumber('OomScoreAdj'), oom_kill_disable: same('OomKillDisable'),
  ulimits: v => ({ Ulimits: Object.entries(mapOf(v)).map(([Name, x]) => (isObj(x) ? { Name, Soft: x.soft, Hard: x.hard } : { Name, Soft: x, Hard: x })) }),
  restart: v => { const [Name, most] = pair(String(v), ':'); return { RestartPolicy: { Name, MaximumRetryCount: Number(most || 0) } } },
  logging: (v, at) => { const { driver, options, ...rest } = mapOf(v); known(rest, at); return { LogConfig: { Type: driver ?? '', Config: asTexts(options) } } },
  read_only: same('ReadonlyRootfs'), privileged: same('Privileged'), init: same('Init'), runtime: same('Runtime'),
  cap_add: same('CapAdd'), cap_drop: same('CapDrop'), sysctls: v => ({ Sysctls: asTexts(v) }),
  // systempaths=unconfined: compose sends empty lists of masked paths instead
  security_opt: v => ({
    SecurityOpt: listOf(v).filter(o => o !== 'systempaths=unconfined'), ...(listOf(v).includes('systempaths=unconfined') ? { MaskedPaths: [], ReadonlyPaths: [] } : {}),
  }),
  dns: same('Dns'), dns_search: same('DnsSearch'), dns_opt: same('DnsOptions'), extra_hosts: same('ExtraHosts'),
  tmpfs: v => ({ Tmpfs: Object.fromEntries(listOf(v).map(t => pair(String(t), ':'))) }),
  devices: v => ({ Devices: listOf(v).map(d => {
    if (isObj(d)) return { PathOnHost: d.source, PathInContainer: d.target ?? d.source, CgroupPermissions: d.permissions ?? 'rwm' }
    const [host, inside, rights] = String(d).split(':')
    return { PathOnHost: host, PathInContainer: inside ?? host, CgroupPermissions: rights ?? 'rwm' }
  }) }),
  device_cgroup_rules: same('DeviceCgroupRules'),
  // None of these is a sandbox's: Docker's own names, for the filter to refuse
  ipc: same('IpcMode'), pid: same('PidMode'), uts: same('UTSMode'), cgroup: same('CgroupnsMode'), cgroup_parent: same('CgroupParent'), userns_mode: same('UsernsMode'),
  group_add: same('GroupAdd'), volumes_from: same('VolumesFrom'), links: same('Links'), storage_opt: same('StorageOpt'),
  ports: v => ({ PortBindings: Object.fromEntries(listOf(v).map(p => [`${String(mapOf(p).target)}/${String(mapOf(p).protocol ?? 'tcp')}`, [{ HostPort: String(mapOf(p).published ?? '') }]])) }),
}
/** What compose does by itself, or what is read below */
const ELSEWHERE = new Set(['container_name', 'labels', 'networks', 'network_mode', 'volumes', 'depends_on', 'pull_policy', 'attach', 'profiles', 'develop'])

function mountsOf(volumes: unknown, volumeName: (key: string) => string, at: string): { Binds: string[]; Mounts: Obj[] } {
  const Binds: string[] = [], Mounts: Obj[] = []
  for (const [i, raw] of listOf(volumes).entries()) {
    const { type, source, target, read_only, volume, bind, tmpfs, consistency, ...rest } = mapOf(raw)
    known(rest, `${at}[${i}]`)
    const Source = type === 'volume' && source !== undefined ? volumeName(String(source)) : source
    const { subpath, nocopy, ...volumeRest } = mapOf(volume), { create_host_path, propagation, ...bindRest } = mapOf(bind), { size, mode, ...tmpfsRest } = mapOf(tmpfs)
    known({ ...volumeRest, ...bindRest, ...tmpfsRest }, `${at}[${i}].${String(type)}`)
    // The short way of writing it, which compose sends as a bind
    if ((type === 'volume' && Source !== undefined && !subpath && !nocopy) || (type === 'bind' && create_host_path && !propagation)) { Binds.push(`${String(Source)}:${String(target)}:${read_only ? 'ro' : 'rw'}`); continue }
    Mounts.push({
      Type: type, ...(Source === undefined ? {} : { Source }), Target: target, ...(read_only ? { ReadOnly: true } : {}),
      ...(type === 'volume' ? { VolumeOptions: { ...(nocopy ? { NoCopy: true } : {}), ...(subpath ? { Subpath: subpath } : {}) } } : {}),
      ...(propagation ? { BindOptions: { Propagation: propagation } } : {}), ...(size || mode ? { TmpfsOptions: { SizeBytes: Number(size ?? 0), Mode: mode } } : {}),
    })
  }
  return { Binds, Mounts }
}

/** config: what `docker compose config --format json` says of the file. dir: the working directory compose has for it */
export function asked(config: unknown, project: string, dir: string): Asked {
  const doc = mapOf(unescaped(config)), networks = mapOf(doc.networks), volumes = mapOf(doc.volumes)
  const { name: _name, services, networks: _n, volumes: _v, ...rest } = doc
  known(rest, 'the file')
  const nameIn = (all: Obj, key: string) => String(mapOf(all[key]).name ?? `${project}_${key}`)
  const own = { [PROJECT]: project }
  return {
    containers: Object.entries(mapOf(services)).map(([service, raw]) => {
      const s = mapOf(raw), at = `${service}`
      const top: Obj = {}, host: Obj = {}
      for (const [key, v] of Object.entries(s)) {
        if (ELSEWHERE.has(key) || key.startsWith('x-') || v === null) continue
        if (Object.hasOwn(TOP, key)) Object.assign(top, TOP[key](v, `${at}.${key}`))
        else if (Object.hasOwn(HOST, key)) Object.assign(host, HOST[key](v, `${at}.${key}`))
        else if (!isEmpty(v)) throw new UnknownSetting(`${at}.${key}`)
      }
      const name = String(s.container_name ?? `${project}-${service}-1`)
      const mode = typeof s.network_mode === 'string' ? s.network_mode : null
      const nets = mode !== null ? [] : Object.entries(isObj(s.networks) ? s.networks : { default: null })
      const { Binds, Mounts } = mountsOf(s.volumes, key => nameIn(volumes, key), `${at}.volumes`)
      return { service, name, body: {
        AttachStdout: true, AttachStderr: true, ...top,
        Labels: { ...asTexts(s.labels), ...own, 'com.docker.compose.project.working_dir': dir, [SERVICE]: service, 'com.docker.compose.oneoff': 'False' },
        HostConfig: { ConsoleSize: [0, 0], ...host, Binds, Mounts, NetworkMode: mode ?? nameIn(networks, nets[0][0]) },
        NetworkingConfig: { EndpointsConfig: Object.fromEntries(nets.map(([key, e]) => {
          const { ipv4_address, ipv6_address, aliases, mac_address, driver_opts, priority: _p, gw_priority, ...more } = mapOf(e)
          known(more, `${at}.networks.${key}`)
          const IPAMConfig = { ...(ipv4_address ? { IPv4Address: ipv4_address } : {}), ...(ipv6_address ? { IPv6Address: ipv6_address } : {}) }
          return [nameIn(networks, key), { IPAMConfig, ...(ipv4_address ? { IPAddress: ipv4_address } : {}), Aliases: [name, service, ...listOf(aliases).map(String)], ...(mac_address ? { MacAddress: mac_address } : {}), ...(driver_opts ? { DriverOpts: asTexts(driver_opts) } : {}), ...(gw_priority ? { GwPriority: gw_priority } : {}) }]
        })) },
      } as unknown as CreateBody }
    }),
    networks: Object.entries(networks).filter(([, n]) => !mapOf(n).external).map(([key, raw]) => {
      const { name: _, driver, driver_opts, internal, ipam, enable_ipv4, enable_ipv6, attachable, labels, ...more } = mapOf(raw), { driver: by, config: blocks, ...ipamMore } = mapOf(ipam)
      known({ ...more, ...ipamMore }, `networks.${key}`)
      return {
        Name: nameIn(networks, key), Labels: { ...asTexts(labels), ...own }, Driver: driver, Internal: internal, Options: asTexts(driver_opts), EnableIPv4: enable_ipv4, EnableIPv6: enable_ipv6, Attachable: attachable,
        IPAM: { Driver: by, Config: listOf(blocks).map(b => {
          const { subnet, gateway, ip_range, ...blockMore } = mapOf(b)
          known(blockMore, `networks.${key}.ipam`)
          return { Subnet: subnet, Gateway: gateway, IPRange: ip_range }
        }) },
      }
    }),
    volumes: Object.entries(volumes).filter(([, v]) => !mapOf(v).external).map(([key, raw]) => {
      const { name: _, driver, driver_opts, labels, ...more } = mapOf(raw)
      known(more, `volumes.${key}`)
      return { Name: nameIn(volumes, key), Labels: { ...asTexts(labels), ...own }, Driver: driver, DriverOpts: asTexts(driver_opts) }
    }),
  }
}
