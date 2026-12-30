import { describe, it, expect } from 'vitest'
import path from 'node:path'
import yaml from 'js-yaml'
import { gatewayIpIn, renewGateway, sandboxAddressesIn, withGateway, withoutGateway, hasGateway, GATEWAY_MAC, type ComposeDoc, type GatewayPlace } from '../../../services/egress/compose'
import { EGRESS_IMAGE } from '../../../services/egress/image'
import { loadRuntime, listRuntimes } from '../../../services/runtimeLoader'
import { fileMount } from '../../../services/composeFiles'
import { allocateSubnet } from '../../../services/subnetPool'
import { COMPOSE_LOGGING } from '../../../services/logMigration'
import { checkCreate, checkNetworkCreate, checkVolumeCreate } from '../../../services/dockerFilter/p9mRules'
import { createBodies } from '../../helpers/composeBodies'
import { fakeHost } from '../../helpers/filterHost'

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
const OWN = `admin/${NAME}`
// The second /28 of the pool: .16 the network, .17 the sandbox's default gateway, .18 dns, .19 the gateway, .20 socat, .21 frps
const BLOCK = allocateSubnet('10.213.0.0/16', ['10.213.0.0/28'])!
const EGRESS_IP = '10.214.1.7'
const VIA = '10.214.0.1'
/** What every container on the sandbox's network and another one has (but the gateway, whose own rules see to it) */
const BRIDGING = { 'net.ipv4.ip_forward': '0', 'net.ipv4.conf.all.rp_filter': '1', 'net.ipv4.conf.default.rp_filter': '1' }
/** And its place on the sandbox's network */
const STRICT = { 'com.docker.network.endpoint.sysctls': 'net.ipv4.conf.IFNAME.rp_filter=1' }

type Service = Record<string, unknown> & {
  environment?: Record<string, string>; networks?: Record<string, Record<string, unknown> | null> | string[]
  sysctls?: Record<string, string>; depends_on?: string[]; dns?: string[]; volumes?: (string | { type: string; source: string; target: string; volume?: { nocopy?: boolean } })[]; labels?: Record<string, string>
}
type Doc = { services: Record<string, Service>; networks: Record<string, Record<string, unknown> | null>; volumes?: Record<string, unknown> }

const runtimes = listRuntimes(DIR)
const networkOf = (rt: string) => loadRuntime(rt, DIR).egress?.network ?? null
const kinds = runtimes.map(r => [r.name, r.egress!.network] as const)
const place = (rt: string, more: Partial<GatewayPlace> = {}): GatewayPlace =>
  ({ network: networkOf(rt)!, block: BLOCK, egressIp: EGRESS_IP, via: VIA, own: OWN, ...more })
const fresh = (rt: string) => structuredClone(loadRuntime(rt, DIR).docker_compose) as unknown as Doc
const gatewayed = (rt: string, network = networkOf(rt)!) => { const d = fresh(rt); withGateway(d as unknown as ComposeDoc, NAME, place(rt, { network })); return d }
/** The same as 0.26.0 made it: an older gateway, frps's address from Docker's pool, no reverse path filtering */
function as0260(d: Doc): Doc {
  d.services.egress.image = 'ghcr.io/csakaszamok/p9m-egress:0.3.0'
  const nets = d.services.frps.networks as Record<string, Record<string, unknown> | null>
  delete nets.default!.ipv4_address
  for (const s of ['frps', 'socat']) delete (d.services[s].networks as typeof nets).default!.driver_opts
  if (!Object.keys(nets.default!).length) nets.default = null
  for (const s of ['frps', 'socat']) d.services[s].sysctls = { 'net.ipv4.ip_forward': '0' }
  return asRoot(d)
}
/** frps and socat as before 0.27: no user, so the image's, root */
function asRoot(d: Doc): Doc {
  for (const s of ['frps', 'socat']) for (const key of ['user', 'cap_drop', 'security_opt']) delete d.services[s][key]
  return d
}
const netNames = (s: Service): string[] => s.networks === undefined ? ['default'] : Array.isArray(s.networks) ? s.networks : Object.keys(s.networks)

describe('the runtimes that get a gateway', () => {
  it('every shipped runtime has one: a macvlan network, qemu a bridge', () => {
    expect(Object.fromEntries(runtimes.map(r => [r.name, r.egress?.network]))).toEqual({ gvisor: 'macvlan', kata: 'macvlan', qemu: 'bridge', sysbox: 'macvlan', 'sysbox-vm': 'macvlan' })
  })
})

describe.each(kinds)('withGateway: %s on a %s network', (rt, network) => {
  const bridge = network === 'bridge'

  it('adds the gateway: its image, rights, addresses, envoy.yaml, fixed MAC, restart, Sablier labels, log limits', () => {
    const doc = gatewayed(rt, network)
    expect(doc.services.egress).toEqual({
      image: EGRESS_IMAGE,
      container_name: `${NAME}-egress`,
      cap_drop: ['ALL'],
      cap_add: ['NET_ADMIN', 'SETUID', 'SETGID'],
      read_only: true,
      security_opt: ['no-new-privileges:true'],
      sysctls: { 'net.ipv4.ip_forward': '0', 'net.ipv6.conf.all.disable_ipv6': '1' },
      environment: { SB_IP: '10.213.0.19', VIP: '10.213.0.17', OUT_IP: EGRESS_IP, OUT_VIA: VIA },
      volumes: [fileMount(OWN, 'envoy.yaml', '/etc/p9m/envoy.yaml', 'ro')],
      networks: { default: { ipv4_address: '10.213.0.19', mac_address: GATEWAY_MAC }, 'egress-net': { ipv4_address: EGRESS_IP } },
      restart: 'unless-stopped',
      labels: { 'sablier.enable': 'true', 'sablier.group': NAME },
      logging: COMPOSE_LOGGING,
    })
    expect(GATEWAY_MAC).toBe('02:70:39:6d:00:03')
  })

  it('the sandbox (and its dns service) look names up at the gateway, the sandbox starts after it; the route through .1 unless Docker gives it', () => {
    const doc = gatewayed(rt, network)
    const before = fresh(rt)
    for (const name of ['sandbox', 'dns'].filter(n => n in before.services)) {
      const s = doc.services[name]
      expect(s.dns, name).toEqual(['10.213.0.19'])
    }
    expect(doc.services.sandbox.depends_on).toEqual([...(before.services.sandbox.depends_on ?? []), 'egress'])
    // Beside the gateway: nothing asks it anything before the sandbox runs, and the sandbox waits for both
    if (doc.services.dns) {
      expect(doc.services.dns.depends_on).toBeUndefined()
      expect(doc.services.sandbox.depends_on).toEqual(['dns', 'egress'])
    }
    expect(doc.services.sandbox.environment?.EGRESS_GATEWAY).toBe(bridge ? undefined : '10.213.0.17')
    if (doc.services.dns) expect(doc.services.dns.environment?.EGRESS_GATEWAY).toBeUndefined()
  })

  it.each([['socat', '10.213.0.20'], ['frps', '10.213.0.21']])('%s at its own address (%s), which the gateway takes as no source; its aliases kept', (service, address) => {
    const nets = (doc: Doc) => doc.services[service].networks as Record<string, Record<string, unknown> | null>
    const now = nets(gatewayed(rt, network)), before = nets(fresh(rt))
    expect(now).toEqual({ ...before, default: { ...before.default, driver_opts: STRICT, ipv4_address: address } })
  })

  // Strict reverse path filtering. all and default: the larger of all's and the
  // interface's counts, and an interface takes default's when Docker puts it in; Engine 26.0.1 to 27.5 puts it in before
  // it writes the two, so from 27.0 on the interface's own is set too
  it("every container on the sandbox's network and another one forwards nothing, and takes no source that is not that network's (frps and socat here)", () => {
    const doc = gatewayed(rt, network)
    const both = Object.entries(doc.services).filter(([, s]) => netNames(s).includes('default') && netNames(s).length > 1).map(([n]) => n)
    expect(both.sort()).toEqual(['egress', 'frps', 'socat'])
    for (const n of both) expect(doc.services[n].sysctls, n).toEqual(n === 'egress' ? { 'net.ipv4.ip_forward': '0', 'net.ipv6.conf.all.disable_ipv6': '1' } : BRIDGING)
    for (const n of both) expect((doc.services[n].networks as Record<string, Record<string, unknown>>).default.driver_opts, n).toEqual(n === 'egress' ? undefined : STRICT)
    for (const [n, s] of Object.entries(doc.services)) if (!both.includes(n)) expect(s.sysctls, n).toEqual(fresh(rt).services[n].sysctls)
  })

  it("the sandbox's own /28 as the Global Constraints say, egress-net external", () => {
    const doc = gatewayed(rt, network)
    const ipam = { config: [{ subnet: BLOCK.subnet, ip_range: BLOCK.ip_range, gateway: '10.213.0.17' }] }
    expect(doc.networks.default).toEqual(bridge
      ? { driver_opts: { 'com.docker.network.bridge.inhibit_ipv4': 'true' }, enable_ipv6: false, ipam }
      : { driver: 'macvlan', internal: true, enable_ipv6: false, ipam })
    expect(doc.networks['egress-net']).toEqual({ external: true })
    expect(doc.networks['traefik-net']).toEqual({ external: true })
  })

  it('what Task 6 reads from the file: the gateway address on egress-net, the gateway and socat in the /28', () => {
    const text = yaml.dump(gatewayed(rt, network), { lineWidth: -1 })
    expect(gatewayIpIn(text)).toBe(EGRESS_IP)
    expect(sandboxAddressesIn(text)).toEqual({ gateway: '10.213.0.19', socat: '10.213.0.20' })
  })

  it('renewGateway: nothing to do on a file of this release; one of 0.26.0 becomes the same as a new one', () => {
    const doc = gatewayed(rt, network)
    expect(renewGateway(doc as unknown as ComposeDoc)).toEqual([])
    expect(doc).toEqual(gatewayed(rt, network))
    const old = as0260(gatewayed(rt, network))
    // The gateway last, wherever it stands in the file
    const order = renewGateway(old as unknown as ComposeDoc)
    expect(order.at(-1)).toBe('egress')
    expect(order.slice(0, -1).sort()).toEqual(['frps', 'socat'])
    expect(old).toEqual(gatewayed(rt, network))
    // Without a gateway: left as it is
    const none = fresh(rt)
    expect(renewGateway(none as unknown as ComposeDoc)).toEqual([])
    expect(none).toEqual(fresh(rt))
    // But its frps and socat of an earlier release, which had no user: those two
    const root = asRoot(fresh(rt))
    expect(root).not.toEqual(fresh(rt))
    expect(renewGateway(root as unknown as ComposeDoc).sort()).toEqual(['frps', 'socat'])
    expect(root).toEqual(fresh(rt))
  })

  // By what the runtime's file says, not by names: a container added to a runtime later is held to it too
  it('every service of the runtime on two networks: any of the settings lost is noticed, and put back', () => {
    const doc = gatewayed(rt, network)
    const both = Object.keys(doc.services).filter(n => n !== 'egress' && netNames(doc.services[n]).length > 1)
    expect(both.length).toBeGreaterThan(0)
    for (const n of both) {
      const s = doc.services[n], net = (d: Doc) => (d.services[n].networks as Record<string, Record<string, unknown>>).default
      expect([s.sysctls, net(doc).driver_opts], n).toEqual([BRIDGING, STRICT])
      const losses: Array<(d: Doc) => void> = [d => { delete d.services[n].sysctls }, d => { delete net(d).driver_opts },
        ...Object.keys(BRIDGING).map(k => (d: Doc) => { const { [k]: _, ...rest } = BRIDGING as Record<string, string>; d.services[n].sysctls = rest })]
      for (const lose of losses) {
        const lost = gatewayed(rt, network)
        lose(lost)
        expect(renewGateway(lost as unknown as ComposeDoc), n).toEqual([n])
        expect(lost).toEqual(doc)
      }
    }
  })

  it('withoutGateway is the exact inverse, but the subnet stays', () => {
    const doc = gatewayed(rt, network)
    withoutGateway(doc as unknown as ComposeDoc, NAME)
    const want = fresh(rt)
    want.networks.default = { ipam: { config: [{ subnet: BLOCK.subnet, ip_range: BLOCK.ip_range }] } }
    expect(doc).toEqual(want)
    expect(hasGateway(doc as unknown as ComposeDoc)).toBe(false)
  })

  it('hasGateway; a second withGateway is refused', () => {
    expect(hasGateway(fresh(rt) as unknown as ComposeDoc)).toBe(false)
    const doc = gatewayed(rt, network)
    expect(hasGateway(doc as unknown as ComposeDoc)).toBe(true)
    expect(() => withGateway(doc as unknown as ComposeDoc, NAME, place(rt, { network }))).toThrow(/already/)
  })
})

describe('withGateway: walking the services, not their names', () => {
  it('a container of any name on both networks forwards nothing and takes no other source; one on its own network only, or on another only, is left as it is', () => {
    const doc = fresh('sysbox')
    doc.services.extra = { image: 'x', networks: ['default', 'traefik-net'] }
    doc.services.mapped = { image: 'x', networks: { default: null, 'traefik-net': null }, sysctls: { 'net.ipv6.conf.all.disable_ipv6': '1' } }
    doc.services.alone = { image: 'x' }
    doc.services.outside = { image: 'x', networks: ['traefik-net'] }
    const before = structuredClone(doc)
    withGateway(doc as unknown as ComposeDoc, NAME, place('sysbox'))
    expect(doc.services.extra.sysctls).toEqual(BRIDGING)
    for (const s of ['extra', 'mapped']) expect(doc.services[s].networks, s).toEqual({ default: { driver_opts: STRICT }, 'traefik-net': null })
    expect(doc.services.mapped.sysctls).toEqual({ 'net.ipv6.conf.all.disable_ipv6': '1', ...BRIDGING })
    expect(doc.services.alone.sysctls).toBeUndefined()
    expect(doc.services.outside.sysctls).toBeUndefined()
    withoutGateway(doc as unknown as ComposeDoc, NAME)
    before.networks.default = { ipam: { config: [{ subnet: BLOCK.subnet, ip_range: BLOCK.ip_range }] } }
    // The same networks, said as a map
    before.services.extra.networks = { default: null, 'traefik-net': null }
    expect(doc).toEqual(before)
  })

  it('frps with its networks as a list gets them as a map, with its address; only what changed is named', () => {
    const doc = fresh('sysbox')
    doc.services.frps.networks = ['default', 'traefik-net']
    doc.services.extra = { image: 'x', networks: ['default', 'traefik-net'] }
    withGateway(doc as unknown as ComposeDoc, NAME, place('sysbox'))
    expect(doc.services.frps.networks).toEqual({ default: { driver_opts: STRICT, ipv4_address: '10.213.0.21' }, 'traefik-net': null })
    expect(doc.services.frps.sysctls).toEqual(BRIDGING)
    delete doc.services.extra.sysctls
    expect(renewGateway(doc as unknown as ComposeDoc)).toEqual(['extra'])
    expect(doc.services.extra.sysctls).toEqual(BRIDGING)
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

  it("its Envoy file is a subpath of the sandboxes' volume", () => {
    const doc = fresh('sysbox')
    withGateway(doc as unknown as ComposeDoc, NAME, place('sysbox'))
    expect(doc.services.egress.volumes).toEqual([{ type: 'volume', source: 'p9m_files', target: '/etc/p9m/envoy.yaml', read_only: true, volume: { subpath: `${OWN}/envoy.yaml`, nocopy: true } }])
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// What compose makes of it passes the Docker filter (Task 3's rules)
// ---------------------------------------------------------------------------------------------------------------------

const BASE = `p9m_base_sha256.${'a'.repeat(64)}.165536.165536`
const at = (v: string, labels: Record<string, string>) => ({ labels, driver: 'local', options: null, mountpoint: `/var/lib/docker/volumes/${v}/_data` })
const host = () => fakeHost({ volume: async v => (v === `${NAME}_system` ? at(v, { 'com.docker.compose.project': NAME, 'p9m.system': 'p9m' }) : v === BASE ? at(v, { 'p9m.base': 'p9m' }) : v.startsWith(`${NAME}_`) ? at(v, { 'com.docker.compose.project': NAME }) : null) })

/** The values Purgatorium puts in for ${…}, as a sandbox's file would have them. */
function concrete(doc: Doc): Doc {
  const vars: Record<string, string> = {
    name: NAME, raw_name: 'X', sandbox_path: OWN, files_volume: 'p9m_sandboxes', system_dir: `/var/lib/docker/volumes/${NAME}_system/_data`, subnet: BLOCK.subnet, ip_range: BLOCK.ip_range,
    dns_ip: BLOCK.dns_ip, cpus: '2', memory: '4g', disk_mb: '10240', owner: 'admin', idle_timeout: '30m', frps_api_auth: `p9m:${'0a'.repeat(16)}`,
    system_base: `/var/lib/docker/volumes/${BASE}/_data`,
  }
  return JSON.parse(JSON.stringify(doc).replace(/\$\{(\w+)\}/g, (_, k: string) => vars[k] ?? 'x')) as Doc
}

function networkBody(n: Record<string, unknown>): Record<string, unknown> {
  const config = ((n.ipam as { config: Record<string, string>[] }).config).map(c => ({ Subnet: c.subnet, IPRange: c.ip_range, Gateway: c.gateway }))
  return {
    Name: `${NAME}_default`, Driver: n.driver ?? '', Scope: '', EnableIPv6: false, IPAM: { Driver: '', Options: null, Config: config }, Internal: n.internal === true,
    Attachable: false, Ingress: false, ConfigOnly: false, ConfigFrom: null, Options: n.driver_opts ?? null,
    Labels: { 'com.docker.compose.project': NAME, 'com.docker.compose.network': 'default' },
  }
}

describe.each(kinds)("what compose makes of it passes the Docker filter: %s on a %s network", (rt, network) => {
  const doc = concrete(gatewayed(rt, network))

  it("the sandbox's network", async () => {
    await expect(checkNetworkCreate(networkBody(doc.networks.default!), host())).resolves.toBeTruthy()
  })

  it('its volumes (sysbox-vm: its system folders, overlays over the base)', async () => {
    for (const [volume, v] of Object.entries(doc.volumes ?? {})) {
      // Not the sandbox's: docker-filter's own, there before it
      if ((v as { external?: boolean } | null)?.external) continue
      const opts = (v as { driver_opts?: Record<string, string> } | null)?.driver_opts
      await expect(checkVolumeCreate({ Name: `${NAME}_${volume}`, Driver: 'local', Labels: { 'com.docker.compose.project': NAME, 'com.docker.compose.volume': volume }, ...(opts ? { DriverOpts: opts } : {}) }, host()), volume).resolves.toBeTruthy()
    }
  })

  it('every container, the gateway in its closed shape among them', async () => {
    for (const [service, body] of Object.entries(createBodies(yaml.dump(doc, { lineWidth: -1 }), NAME))) {
      const kept = await checkCreate(body, host())
      expect(kept.Image, service).toBe(doc.services[service].image)
    }
  })
})
