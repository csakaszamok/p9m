import { describe, it, expect } from 'vitest'
import path from 'node:path'
import yaml from 'js-yaml'
import { gatewayIpIn, sandboxAddressesIn, withGateway, withoutGateway, hasGateway, GATEWAY_MAC, type ComposeDoc, type GatewayPlace } from '../../../services/egress/compose'
import { EGRESS_IMAGE } from '../../../services/egress/image'
import { loadRuntime, listRuntimes } from '../../../services/runtimeLoader'
import { allocateSubnet } from '../../../services/subnetPool'
import { COMPOSE_LOGGING } from '../../../services/logMigration'
import { runtimeImages } from '../../../services/dockerFilter/images'
import { checkCreate, checkNetworkCreate, checkVolumeCreate, type Host, type Labels } from '../../../services/dockerFilter/p9mRules'

const compose = (egress: string, subnet = '10.213.0.16/28') => `
services:
  sandbox: {}
  egress:
    networks:
      default: { ipv4_address: 10.213.0.19 }
      egress-net: { ipv4_address: ${egress} }
networks:
  default:
    ipam:
      config:
        - subnet: "${subnet}"
`

describe('gatewayIpIn', () => {
  it("the egress service's address on egress-net", () => {
    expect(gatewayIpIn(compose('10.214.1.0'))).toBe('10.214.1.0')
  })
  it('null without one, or for anything that is not an IPv4 address', () => {
    expect(gatewayIpIn('services: {}\n')).toBeNull()
    expect(gatewayIpIn('not: [yaml')).toBeNull()
    expect(gatewayIpIn('services:\n  egress:\n    networks: [egress-net]\n')).toBeNull()
    for (const bad of ['10.214.1.0/24', '10.214.1', 'fd00::1', '"x"']) expect(gatewayIpIn(compose(bad)), bad).toBeNull()
  })
  it("another service's address does not count", () => {
    expect(gatewayIpIn('services:\n  sandbox:\n    networks:\n      egress-net: { ipv4_address: 10.214.1.0 }\n')).toBeNull()
  })
})

describe('sandboxAddressesIn', () => {
  it("the gateway (.3) and socat (.4) of the sandbox's own /28", () => {
    expect(sandboxAddressesIn(compose('10.214.1.0'))).toEqual({ gateway: '10.213.0.19', socat: '10.213.0.20' })
  })
  it('null without a /28', () => {
    expect(sandboxAddressesIn('services: {}\n')).toBeNull()
    expect(sandboxAddressesIn(compose('10.214.1.0', '10.213.0.0/24'))).toBeNull()
    expect(sandboxAddressesIn(compose('10.214.1.0', 'x'))).toBeNull()
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// withGateway / withoutGateway, over every runtime file
// ---------------------------------------------------------------------------------------------------------------------

const DIR = path.join(process.cwd(), 'runtimes')
const NAME = 'p9m-X'
const HOST_DIR = `/srv/p9m/opt/sandboxes/admin/${NAME}`
// The second /28 of the pool: .16 the network, .17 the sandbox's default gateway, .18 dns, .19 the gateway, .20 socat
const BLOCK = allocateSubnet('10.213.0.0/16', ['10.213.0.0/28'])!
const EGRESS_IP = '10.214.1.7'
const VIA = '10.214.0.1'

type Service = Record<string, unknown> & {
  environment?: Record<string, string>; networks?: Record<string, Record<string, unknown> | null> | string[]
  sysctls?: Record<string, string>; depends_on?: string[]; dns?: string[]; volumes?: (string | { type: string; source: string; target: string; volume?: { nocopy?: boolean } })[]; labels?: Record<string, string>
}
type Doc = { services: Record<string, Service>; networks: Record<string, Record<string, unknown> | null>; volumes?: Record<string, unknown> }

const runtimes = listRuntimes(DIR)
const networkOf = (rt: string) => loadRuntime(rt, DIR).egress?.network ?? null
const place = (rt: string, more: Partial<GatewayPlace> = {}): GatewayPlace =>
  ({ network: networkOf(rt)!, block: BLOCK, egressIp: EGRESS_IP, via: VIA, sandboxDir: HOST_DIR, ...more })
const fresh = (rt: string) => structuredClone(loadRuntime(rt, DIR).docker_compose) as unknown as Doc
const gatewayed = (rt: string) => { const d = fresh(rt); withGateway(d as unknown as ComposeDoc, NAME, place(rt)); return d }
const netNames = (s: Service): string[] => s.networks === undefined ? ['default'] : Array.isArray(s.networks) ? s.networks : Object.keys(s.networks)

describe('the runtimes that get a gateway', () => {
  it('every shipped runtime has one: a macvlan network, qemu a bridge', () => {
    expect(Object.fromEntries(runtimes.map(r => [r.name, r.egress?.network]))).toEqual({ kata: 'macvlan', qemu: 'bridge', sysbox: 'macvlan', 'sysbox-vm': 'macvlan' })
  })
})

describe.each(runtimes.map(r => r.name))('withGateway: %s', rt => {
  const bridge = networkOf(rt) === 'bridge'

  it('adds the gateway: its image, rights, addresses, envoy.yaml, fixed MAC, restart, Sablier labels, log limits', () => {
    const doc = gatewayed(rt)
    expect(doc.services.egress).toEqual({
      image: EGRESS_IMAGE,
      container_name: `${NAME}-egress`,
      cap_drop: ['ALL'],
      cap_add: ['NET_ADMIN', 'SETUID', 'SETGID'],
      read_only: true,
      security_opt: ['no-new-privileges:true'],
      sysctls: { 'net.ipv4.ip_forward': '0', 'net.ipv6.conf.all.disable_ipv6': '1' },
      environment: { SB_IP: '10.213.0.19', VIP: '10.213.0.17', OUT_IP: EGRESS_IP, OUT_VIA: VIA },
      volumes: [`${HOST_DIR}/envoy.yaml:/etc/p9m/envoy.yaml:ro`],
      networks: { default: { ipv4_address: '10.213.0.19', mac_address: GATEWAY_MAC }, 'egress-net': { ipv4_address: EGRESS_IP } },
      restart: 'unless-stopped',
      labels: { 'sablier.enable': 'true', 'sablier.group': NAME },
      logging: COMPOSE_LOGGING,
    })
    expect(GATEWAY_MAC).toBe('02:70:39:6d:00:03')
  })

  it('the sandbox (and its dns service) look names up at the gateway and start after it; the route through .1 unless Docker gives it', () => {
    const doc = gatewayed(rt)
    const before = fresh(rt)
    for (const name of ['sandbox', 'dns'].filter(n => n in before.services)) {
      const s = doc.services[name]
      expect(s.dns, name).toEqual(['10.213.0.19'])
      expect(s.depends_on, name).toEqual([...(before.services[name].depends_on ?? []), 'egress'])
    }
    expect(doc.services.sandbox.environment?.EGRESS_GATEWAY).toBe(bridge ? undefined : '10.213.0.17')
    if (doc.services.dns) expect(doc.services.dns.environment?.EGRESS_GATEWAY).toBeUndefined()
  })

  it('socat at .4, its aliases kept', () => {
    const doc = gatewayed(rt)
    const nets = doc.services.socat.networks as Record<string, Record<string, unknown>>
    expect(nets.default).toEqual({ ...(fresh(rt).services.socat.networks as Record<string, Record<string, unknown>>).default, ipv4_address: '10.213.0.20' })
  })

  it("every container on the sandbox's network and another one forwards nothing (frps and socat here)", () => {
    const doc = gatewayed(rt)
    const both = Object.entries(doc.services).filter(([, s]) => netNames(s).includes('default') && netNames(s).length > 1).map(([n]) => n)
    expect(both.sort()).toEqual(['egress', 'frps', 'socat'])
    for (const n of both) expect(doc.services[n].sysctls?.['net.ipv4.ip_forward'], n).toBe('0')
    for (const [n, s] of Object.entries(doc.services)) if (!both.includes(n)) expect(s.sysctls, n).toBeUndefined()
  })

  it("the sandbox's own /28 as the Global Constraints say, egress-net external", () => {
    const doc = gatewayed(rt)
    const ipam = { config: [{ subnet: BLOCK.subnet, ip_range: BLOCK.ip_range, gateway: '10.213.0.17' }] }
    expect(doc.networks.default).toEqual(bridge
      ? { driver_opts: { 'com.docker.network.bridge.inhibit_ipv4': 'true' }, enable_ipv6: false, ipam }
      : { driver: 'macvlan', internal: true, enable_ipv6: false, ipam })
    expect(doc.networks['egress-net']).toEqual({ external: true })
    expect(doc.networks['traefik-net']).toEqual({ external: true })
  })

  it('what Task 6 reads from the file: the gateway address on egress-net, the gateway and socat in the /28', () => {
    const text = yaml.dump(gatewayed(rt), { lineWidth: -1 })
    expect(gatewayIpIn(text)).toBe(EGRESS_IP)
    expect(sandboxAddressesIn(text)).toEqual({ gateway: '10.213.0.19', socat: '10.213.0.20' })
  })

  it('withoutGateway is the exact inverse, but the subnet stays', () => {
    const doc = gatewayed(rt)
    withoutGateway(doc as unknown as ComposeDoc, NAME)
    const want = fresh(rt)
    want.networks.default = { ipam: { config: [{ subnet: BLOCK.subnet, ip_range: BLOCK.ip_range }] } }
    expect(doc).toEqual(want)
    expect(hasGateway(doc as unknown as ComposeDoc)).toBe(false)
  })

  it('hasGateway; a second withGateway is refused', () => {
    expect(hasGateway(fresh(rt) as unknown as ComposeDoc)).toBe(false)
    const doc = gatewayed(rt)
    expect(hasGateway(doc as unknown as ComposeDoc)).toBe(true)
    expect(() => withGateway(doc as unknown as ComposeDoc, NAME, place(rt))).toThrow(/already/)
  })
})

describe('withGateway: walking the services, not their names', () => {
  it('a container of any name on both networks forwards nothing; one on its own network only, or on another only, is left as it is', () => {
    const doc = fresh('sysbox')
    doc.services.extra = { image: 'x', networks: ['default', 'traefik-net'] }
    doc.services.mapped = { image: 'x', networks: { default: null, 'traefik-net': null }, sysctls: { 'net.ipv6.conf.all.disable_ipv6': '1' } }
    doc.services.alone = { image: 'x' }
    doc.services.outside = { image: 'x', networks: ['traefik-net'] }
    const before = structuredClone(doc)
    withGateway(doc as unknown as ComposeDoc, NAME, place('sysbox'))
    expect(doc.services.extra.sysctls).toEqual({ 'net.ipv4.ip_forward': '0' })
    expect(doc.services.mapped.sysctls).toEqual({ 'net.ipv6.conf.all.disable_ipv6': '1', 'net.ipv4.ip_forward': '0' })
    expect(doc.services.alone.sysctls).toBeUndefined()
    expect(doc.services.outside.sysctls).toBeUndefined()
    withoutGateway(doc as unknown as ComposeDoc, NAME)
    before.networks.default = { ipam: { config: [{ subnet: BLOCK.subnet, ip_range: BLOCK.ip_range }] } }
    expect(doc).toEqual(before)
  })

  // A custom runtime with egress: shapes that would defeat the gateway, or lose entries, are refused, the file untouched
  it.each([
    ['the sandbox on another network too', (d: Doc) => { d.services.sandbox.networks = ['default', 'traefik-net'] }, /sandbox service is also on another network/],
    ["the sandbox's environment as a list", (d: Doc) => { (d.services.sandbox as Record<string, unknown>).environment = ['A=1'] }, /sandbox service's environment must be a map/],
    ['sysctls as a list on a container on both networks', (d: Doc) => { (d.services.frps as Record<string, unknown>).sysctls = ['net.core.somaxconn=1024'] }, /frps service's sysctls must be a map/],
    ['the sandbox on another network only', (d: Doc) => { d.services.sandbox.networks = ['traefik-net'] }, /sandbox service must be on its own network only/],
    ['the sandbox on another network only, as a map', (d: Doc) => { d.services.sandbox.networks = { 'traefik-net': null } }, /sandbox service must be on its own network only/],
    ["the sandbox on the host's network", (d: Doc) => { (d.services.sandbox as Record<string, unknown>).network_mode = 'host' }, /sandbox service must have no network_mode/],
    ["the sandbox in another container's network", (d: Doc) => { (d.services.sandbox as Record<string, unknown>).network_mode = 'service:frps' }, /sandbox service must have no network_mode/],
    ["socat's networks as a list", (d: Doc) => { d.services.socat.networks = ['default', 'traefik-net'] }, /socat service's networks must be a map/],
  ])('refused: %s', (_, change, message) => {
    const doc = fresh('sysbox')
    change(doc)
    const before = structuredClone(doc)
    expect(() => withGateway(doc as unknown as ComposeDoc, NAME, place('sysbox'))).toThrow(message)
    expect(doc).toEqual(before)
  })

  it("qemu: the sandbox's environment is not touched, so a list there is no matter", () => {
    const doc = fresh('qemu')
    ;(doc.services.sandbox as Record<string, unknown>).environment = ['A=1']
    expect(() => withGateway(doc as unknown as ComposeDoc, NAME, place('qemu'))).not.toThrow()
  })

  it('a $ in the host path stays a $ for compose', () => {
    const doc = fresh('sysbox')
    withGateway(doc as unknown as ComposeDoc, NAME, place('sysbox', { sandboxDir: '/srv/a$b/p9m-X' }))
    expect(doc.services.egress.volumes).toEqual(['/srv/a$$b/p9m-X/envoy.yaml:/etc/p9m/envoy.yaml:ro'])
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// What compose makes of it passes the Docker filter (Task 3's rules)
// ---------------------------------------------------------------------------------------------------------------------

const PROJECT_LABELS: Labels = { 'com.docker.compose.project': NAME, 'com.docker.compose.project.working_dir': `/opt/sandboxes/admin/${NAME}` }

function fakeHost(): Host {
  return {
    ownProject: async () => 'p9m',
    sandboxesDir: '/opt/sandboxes',
    hostSandboxesDir: async () => '/srv/p9m/opt/sandboxes',
    sandboxPath: () => 'ok',
    mountRoots: [], ownFolders: async () => [],
    backupFolder: null,
    backupSshDir: async () => null,
    runtimeBinaries: async () => [],
    subnetPool: '10.213.0.0/16',
    ownImageId: async () => '',
    executorImageId: async () => null,
    runtimeImages: runtimeImages('runtimes'), sysAdminProfile: null,
    projectImages: async () => [],
    isSandboxProject: async p => p === NAME,
    volume: async name => (name.startsWith(`${NAME}_`) ? { labels: { 'com.docker.compose.project': NAME } } : null),
    volumeUsers: async () => [],
    network: async name => {
      if (name === `${NAME}_default`) return { id: 'n1', name, labels: { 'com.docker.compose.project': NAME } }
      if (name === 'traefik-net') return { id: 'n3', name, labels: { 'com.docker.compose.project': 'p9m' } }
      if (name === 'egress-net') return { id: 'n4', name, labels: { 'com.docker.compose.project': 'p9m' } }
      return null
    },
  }
}

/** The values Purgatorium puts in for ${…}, as a sandbox's file would have them. */
function concrete(doc: Doc): Doc {
  const vars: Record<string, string> = {
    name: NAME, raw_name: 'X', sandbox_dir: HOST_DIR, host_users_dir: '/srv/p9m/opt/sandboxes/admin', subnet: BLOCK.subnet, ip_range: BLOCK.ip_range,
    dns_ip: BLOCK.dns_ip, cpus: '2', memory: '4g', disk_mb: '10240', owner: 'admin',
    system_base: `/srv/p9m/opt/sandboxes/.Bases/sha256.${'a'.repeat(64)}.165536.165536`,
  }
  return JSON.parse(JSON.stringify(doc).replace(/\$\{(\w+)\}/g, (_, k: string) => vars[k] ?? 'x')) as Doc
}

const mapOf = (v: unknown): Record<string, string> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, string> : {})

/**
 * The create body compose (5.x) sends for a service, built by hand in the shape of the bodies it was recorded sending
 * (tests/services/dockerFilter/fixtures/recorded.txt): binds with their mode, named volumes under the project's name,
 * capabilities with CAP_, each network an endpoint with its address and MAC. Once CI has run tests/egress.sh with
 * DOCKER_RULES=report, the bodies it recorded replace these.
 */
function createBody(service: string, s: Service): Record<string, unknown> {
  const binds = (s.volumes ?? []).flatMap(v => {
    if (typeof v !== 'string') return []
    const [src, dst, mode] = v.replace(/\$\$/g, '$').split(':')
    return [`${src.startsWith('/') ? src : `${NAME}_${src}`}:${dst}:${mode ?? 'rw'}`]
  })
  // The long syntax (sysbox-vm's system folders, nocopy): compose sends it as Mounts
  const mounts = (s.volumes ?? []).flatMap(v => typeof v === 'string' ? [] : [{ Type: v.type, Source: `${NAME}_${v.source}`, Target: v.target, ...(v.volume?.nocopy ? { VolumeOptions: { NoCopy: true } } : {}) }])
  const nets = netNames(s)
  const endpoint = (n: string) => {
    const e = Array.isArray(s.networks) ? {} : mapOf(s.networks?.[n])
    return { IPAMConfig: e.ipv4_address ? { IPv4Address: e.ipv4_address } : {}, Aliases: [`${NAME}-${service}`, service, ...((e.aliases as unknown as string[]) ?? [])], MacAddress: e.mac_address ?? '' }
  }
  const netName = (n: string) => (n === 'default' ? `${NAME}_default` : n)
  const restart = s.restart === 'unless-stopped' ? { Name: 'unless-stopped', MaximumRetryCount: 0 } : null
  return {
    Hostname: '', AttachStdout: true, AttachStderr: true, Image: s.image,
    Env: Object.entries(s.environment ?? {}).map(([k, v]) => `${k}=${v}`),
    Labels: { ...PROJECT_LABELS, 'com.docker.compose.service': service, ...(s.labels ?? {}) },
    HostConfig: {
      Binds: binds, ...(mounts.length ? { Mounts: mounts } : {}), NetworkMode: netName(nets[0]), RestartPolicy: restart,
      LogConfig: s.logging ? { Type: (s.logging as { driver: string }).driver, Config: (s.logging as { options: object }).options } : null,
      CapAdd: ((s.cap_add as string[] | undefined) ?? []).map(c => `CAP_${c}`), CapDrop: s.cap_drop ?? null, SecurityOpt: s.security_opt ?? null,
      ReadonlyRootfs: s.read_only === true, Sysctls: s.sysctls ?? null, Dns: s.dns ?? null, Runtime: s.runtime ?? '',
      Devices: ((s.devices as string[] | undefined) ?? []).map(d => ({ PathOnHost: d, PathInContainer: d, CgroupPermissions: 'rwm' })),
      DeviceCgroupRules: s.device_cgroup_rules ?? null,
      ...(s.runtime === 'kata' ? { MaskedPaths: [], ReadonlyPaths: [] } : {}),
      ConsoleSize: [0, 0],
    },
    NetworkingConfig: { EndpointsConfig: Object.fromEntries(nets.map(n => [netName(n), endpoint(n)])) },
  }
}

function networkBody(n: Record<string, unknown>): Record<string, unknown> {
  const config = ((n.ipam as { config: Record<string, string>[] }).config).map(c => ({ Subnet: c.subnet, IPRange: c.ip_range, Gateway: c.gateway }))
  return {
    Name: `${NAME}_default`, Driver: n.driver ?? '', Scope: '', EnableIPv6: false, IPAM: { Driver: '', Options: null, Config: config }, Internal: n.internal === true,
    Attachable: false, Ingress: false, ConfigOnly: false, ConfigFrom: null, Options: n.driver_opts ?? null,
    Labels: { 'com.docker.compose.project': NAME, 'com.docker.compose.network': 'default' },
  }
}

describe.each(runtimes.map(r => r.name))("what compose makes of it passes the Docker filter: %s", rt => {
  const doc = concrete(gatewayed(rt))

  it("the sandbox's network", async () => {
    await expect(checkNetworkCreate(networkBody(doc.networks.default!), fakeHost())).resolves.toBeTruthy()
  })

  it('its volumes (sysbox-vm: its system folders, overlays over the base)', async () => {
    for (const [volume, v] of Object.entries(doc.volumes ?? {})) {
      const opts = (v as { driver_opts?: Record<string, string> } | null)?.driver_opts
      await expect(checkVolumeCreate({ Name: `${NAME}_${volume}`, Driver: 'local', Labels: { 'com.docker.compose.project': NAME, 'com.docker.compose.volume': volume }, ...(opts ? { DriverOpts: opts } : {}) }, fakeHost()), volume).resolves.toBeTruthy()
    }
  })

  it('every container, the gateway in its closed shape among them', async () => {
    for (const [service, s] of Object.entries(doc.services)) {
      const kept = await checkCreate(createBody(service, s), fakeHost())
      expect(kept.Image, service).toBe(s.image)
    }
  })
})
