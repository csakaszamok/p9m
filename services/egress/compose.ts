import yaml from 'js-yaml'
import { isAddress } from './addresses'
import { EGRESS_IMAGE } from './image'
import { COMPOSE_LOGGING } from '../logRotation'
import { allocateSubnet, type SubnetBlock } from '../subnetPool'

import { ENVOY_FILE, GATEWAY_SERVICE } from './envoyFile'
import { withBesideUsers } from '../besideUsers'
import { fileMount, withoutFilesVolume } from '../composeFiles'
export { GATEWAY_SERVICE }
const EGRESS_NET = 'egress-net'

type Doc = { services?: Record<string, { networks?: unknown } | null>; networks?: Record<string, { ipam?: { config?: Array<{ subnet?: unknown }> } } | null> }

function load(text: string): Doc | null {
  try {
    const doc = yaml.load(text) as unknown
    return doc && typeof doc === 'object' ? doc as Doc : null
  } catch { return null }
}

const plainIp = (v: unknown): v is string => typeof v === 'string' && !v.includes('/') && isAddress(v)

/** The gateway's address on egress-net (its service's networks.egress-net.ipv4_address): it says which sandbox asks. */
export function gatewayIpIn(text: string): string | null {
  const nets = load(text)?.services?.[GATEWAY_SERVICE]?.networks
  if (!nets || typeof nets !== 'object' || Array.isArray(nets)) return null
  const ip = (nets as Record<string, { ipv4_address?: unknown } | null>)[EGRESS_NET]?.ipv4_address
  return plainIp(ip) ? ip : null
}

/** The sandbox's own /28, its default network's subnet; null without one. */
function subnetOf(doc: Doc | null): string | null {
  const subnet = doc?.networks?.default?.ipam?.config?.[0]?.subnet
  if (typeof subnet !== 'string') return null
  const m = /^\d+\.\d+\.\d+\.(\d+)\/28$/.exec(subnet)
  return m && isAddress(subnet) && Number(m[1]) % 16 === 0 ? subnet : null
}

/** In the sandbox's own /28: .3 the gateway, .4 socat. Null without one. */
export function sandboxAddressesIn(text: string): { gateway: string; socat: string } | null {
  const subnet = subnetOf(load(text))
  if (subnet === null) return null
  const m = /^(.*)\.(\d+)\/28$/.exec(subnet)!, base = Number(m[2])
  return { gateway: `${m[1]}.${base + 3}`, socat: `${m[1]}.${base + 4}` }
}

// ---------------------------------------------------------------------------------------------------------------------
// The gateway in a sandbox's compose file
// ---------------------------------------------------------------------------------------------------------------------

/** A parsed compose file. */
export type ComposeDoc = Record<string, unknown>

/**
 * Where the gateway goes. own: the sandbox's folder below opt/sandboxes, <owner>/<name>, for its envoy.yaml; the caller
 * puts the volume it is mounted from into the file (withFilesVolume), as the runtimes have it.
 */
export interface GatewayPlace { network: 'macvlan' | 'bridge'; block: SubnetBlock; egressIp: string; via: string; own: string }

/** The gateway's MAC on the sandbox's network, the same at every start: the sandbox's ARP entry for .1 stays right. */
export const GATEWAY_MAC = '02:70:39:6d:00:03'
const SANDBOX_NET = 'default'
const FORWARD = 'net.ipv4.ip_forward'
/**
 * What every container on the sandbox's network and another one has. No forwarding: the sandbox could route through it.
 * And only packets whose source is on the network they come in by (strict reverse path filtering). all and default: the
 * larger of all's value and the interface's counts, and Docker puts the interfaces in later, which take default's (else
 * the host's own, often 2, loose).
 * Engine 26.0.1 to 27.5 puts them in first: STRICT sets the interface itself, from 27.0 on (26 does not know it, docs/security.md).
 */
const BRIDGING = { [FORWARD]: '0', 'net.ipv4.conf.all.rp_filter': '1', 'net.ipv4.conf.default.rp_filter': '1' }
const STRICT = { 'com.docker.network.endpoint.sysctls': 'net.ipv4.conf.IFNAME.rp_filter=1' }
const INHIBIT = 'com.docker.network.bridge.inhibit_ipv4'
const ENVOY_TARGET = '/etc/p9m/envoy.yaml'

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)

function servicesOf(doc: ComposeDoc): Record<string, Obj> {
  const s = doc.services
  return isObj(s) ? Object.fromEntries(Object.entries(s).filter((e): e is [string, Obj] => isObj(e[1]))) : {}
}

/** The networks a service is on: its own network when it names none. */
function networksOf(s: Obj): string[] {
  const n = s.networks
  if (n === undefined || n === null) return [SANDBOX_NET]
  return Array.isArray(n) ? n.map(String) : isObj(n) ? Object.keys(n) : []
}

/** On the sandbox's network and another one: it must be no way out for the sandbox. */
const bridging = (s: Obj): boolean => { const n = networksOf(s); return n.includes(SANDBOX_NET) && n.length > 1 }

function addDependency(s: Obj, on: string): void {
  const d = s.depends_on
  if (isObj(d)) d[on] = { condition: 'service_started' }
  else s.depends_on = [...(Array.isArray(d) ? d : []), on]
}

function removeDependency(s: Obj, on: string): void {
  const d = s.depends_on
  if (isObj(d)) { delete d[on]; if (!Object.keys(d).length) delete s.depends_on }
  else if (Array.isArray(d)) { const rest = d.filter(x => x !== on); if (rest.length) s.depends_on = rest; else delete s.depends_on }
}

/** Those at a fixed address, which the gateway takes as no source (images/egress/entry.sh); null: Docker's pool. */
const FIXED = { socat: 'socat_ip', frps: 'frps_ip' } as const

/** Every bridging container but the gateway (its own rules hold it) as BRIDGING and STRICT, socat and frps at their addresses. */
function guardBridging(services: Record<string, Obj>, block: SubnetBlock | null): void {
  for (const [key, s] of Object.entries(services)) {
    if (key === GATEWAY_SERVICE || !bridging(s)) continue
    s.sysctls = { ...(isObj(s.sysctls) ? s.sysctls : {}), ...BRIDGING }
    // A list of names has no place for an option
    const nets: Obj = isObj(s.networks) ? s.networks : Object.fromEntries(networksOf(s).map(n => [n, null]))
    const own = isObj(nets[SANDBOX_NET]) ? nets[SANDBOX_NET] : {}
    nets[SANDBOX_NET] = { ...own, driver_opts: { ...(isObj(own.driver_opts) ? own.driver_opts : {}), ...STRICT } }
    s.networks = nets
  }
  for (const [key, address] of Object.entries(FIXED)) {
    const nets = services[key]?.networks
    if (!block || !isObj(nets)) continue
    const own = nets[SANDBOX_NET]
    nets[SANDBOX_NET] = { ...(isObj(own) ? own : {}), ipv4_address: block[address] }
  }
}

export const hasGateway = (doc: ComposeDoc): boolean => GATEWAY_SERVICE in servicesOf(doc)

/**
 * What withGateway cannot make safe, or would rewrite and lose entries of (a custom runtime's file): refused, before
 * anything is changed. The sandbox anywhere but on its own network alone (another network too or instead, the host's or
 * another container's network) would go out with no gateway in the path.
 */
function checkShapes(services: Record<string, Obj>, place: GatewayPlace): void {
  const sandbox = services.sandbox
  if (sandbox && sandbox.network_mode !== undefined) throw new Error('Egress gateway: the sandbox service must have no network_mode, or it would go out around its gateway')
  if (sandbox && bridging(sandbox)) throw new Error('Egress gateway: the sandbox service is also on another network, where it could go out around its gateway')
  if (sandbox && networksOf(sandbox).join() !== SANDBOX_NET) throw new Error('Egress gateway: the sandbox service must be on its own network only, behind its gateway')
  if (sandbox && place.network === 'macvlan' && sandbox.environment !== undefined && !isObj(sandbox.environment)) {
    throw new Error("Egress gateway: the sandbox service's environment must be a map (KEY: value), not a list")
  }
  for (const [key, s] of Object.entries(services)) {
    if (bridging(s) && s.sysctls !== undefined && !isObj(s.sysctls)) throw new Error(`Egress gateway: the ${key} service's sysctls must be a map, not a list`)
  }
  if (services.socat && !isObj(services.socat.networks)) throw new Error("Egress gateway: the socat service's networks must be a map, so it can be given its address")
}

/**
 * Adds the egress gateway to a sandbox's compose file, in place: the gateway (the shape the Docker filter allows it,
 * services/dockerFilter/p9mRules.ts checkGatewayCreate); the sandbox (and its dns service) look names up at the gateway,
 * and the sandbox starts after it, and without Docker's route (macvlan) takes .1 as its own from EGRESS_GATEWAY; dns may
 * start beside the gateway, as only the sandbox asks it, which waits for both; socat at .4, the address Purgatorium
 * gives this server's own names, frps at .5; any container that is also on another network neither forwards nor takes
 * another network's sources (BRIDGING); the sandbox's own /28 as the runtime's network kind; egress-net.
 */
export function withGateway(doc: ComposeDoc, name: string, place: GatewayPlace): void {
  if (hasGateway(doc)) throw new Error(`${name} already has an egress gateway`)
  const { block, egressIp, via } = place
  const services = servicesOf(doc)
  checkShapes(services, place)
  guardBridging(services, block)
  for (const key of ['sandbox', 'dns']) {
    const s = services[key]
    if (!s) continue
    s.dns = [block.gateway_ip]
  }
  if (services.sandbox) addDependency(services.sandbox, GATEWAY_SERVICE)
  if (services.sandbox && place.network === 'macvlan') {
    services.sandbox.environment = { ...(isObj(services.sandbox.environment) ? services.sandbox.environment : {}), EGRESS_GATEWAY: block.vip }
  }
  ;(doc.services as Obj)[GATEWAY_SERVICE] = {
    image: EGRESS_IMAGE,
    container_name: `${name}-${GATEWAY_SERVICE}`,
    cap_drop: ['ALL'],
    cap_add: ['NET_ADMIN', 'SETUID', 'SETGID'],
    read_only: true,
    security_opt: ['no-new-privileges:true'],
    sysctls: { [FORWARD]: '0', 'net.ipv6.conf.all.disable_ipv6': '1' },
    environment: { SB_IP: block.gateway_ip, VIP: block.vip, OUT_IP: egressIp, OUT_VIA: via },
    volumes: [fileMount(place.own, ENVOY_FILE, ENVOY_TARGET, 'ro')],
    networks: { [SANDBOX_NET]: { ipv4_address: block.gateway_ip, mac_address: GATEWAY_MAC }, [EGRESS_NET]: { ipv4_address: egressIp } },
    restart: 'unless-stopped',
    labels: { 'sablier.enable': 'true', 'sablier.group': name },
    logging: structuredClone(COMPOSE_LOGGING),
  }
  const networks: Obj = isObj(doc.networks) ? doc.networks : (doc.networks = {})
  const ipam = { config: [{ subnet: block.subnet, ip_range: block.ip_range, gateway: block.vip }] }
  // No IPv6 on it, whatever the daemon's default-network-opts say: the gateway passes IPv4 only, and an IPv6 route
  // through the host would go around it (the Docker filter refuses an explicit true, not a default)
  networks[SANDBOX_NET] = place.network === 'macvlan'
    ? { driver: 'macvlan', internal: true, enable_ipv6: false, ipam }
    : { driver_opts: { [INHIBIT]: 'true' }, enable_ipv6: false, ipam }
  networks[EGRESS_NET] = { external: true }
}

/**
 * The order their containers are made anew in: the gateway last. Its old one goes on filtering until frps and socat take
 * no other network's sources, and while it is away nothing else leads out.
 */
export const renewOrder = (services: string[]): string[] => [...services.filter(s => s !== GATEWAY_SERVICE), ...services.filter(s => s === GATEWAY_SERVICE)]

/**
 * Brings what is beside the sandbox in a file an earlier release made to this one's, in place: frps and socat as the
 * users the runtimes give them; with a gateway also its image, and those beside it as withGateway makes them now. The
 * services it changed, whose containers are to be made anew, in that order; none for a file of this release.
 */
export function renewGateway(doc: ComposeDoc): string[] {
  const services = servicesOf(doc)
  const before = Object.fromEntries(Object.entries(services).map(([key, s]) => [key, JSON.stringify(s)]))
  withBesideUsers(services)
  if (hasGateway(doc)) {
    services[GATEWAY_SERVICE].image = EGRESS_IMAGE
    const subnet = subnetOf(doc)
    guardBridging(services, subnet === null ? null : allocateSubnet(subnet, []))
  }
  return renewOrder(Object.keys(services).filter(key => JSON.stringify(services[key]) !== before[key]))
}

/** Takes the gateway out again, in place: the exact inverse of withGateway, but the sandbox keeps its /28. The files'
 * volume goes too when only the gateway mounted it (a sandbox made before 0.26). */
export function withoutGateway(doc: ComposeDoc, name: string): void {
  if (!hasGateway(doc)) return
  const services = servicesOf(doc)
  delete (doc.services as Obj)[GATEWAY_SERVICE]
  withoutFilesVolume(doc)
  for (const key of ['sandbox', 'dns']) {
    const s = services[key]
    if (!s) continue
    delete s.dns
    removeDependency(s, GATEWAY_SERVICE)
  }
  const env = services.sandbox?.environment
  if (isObj(env)) delete env.EGRESS_GATEWAY
  for (const key of Object.keys(FIXED)) {
    const nets = services[key]?.networks
    if (!isObj(nets) || !isObj(nets[SANDBOX_NET])) continue
    delete nets[SANDBOX_NET].ipv4_address
  }
  for (const [key, s] of Object.entries(services)) {
    if (key === GATEWAY_SERVICE || !bridging(s)) continue
    if (isObj(s.sysctls)) {
      for (const sysctl of Object.keys(BRIDGING)) delete s.sysctls[sysctl]
      if (!Object.keys(s.sysctls).length) delete s.sysctls
    }
    const own = isObj(s.networks) ? s.networks[SANDBOX_NET] : null
    if (!isObj(own)) continue
    if (isObj(own.driver_opts)) {
      for (const option of Object.keys(STRICT)) delete own.driver_opts[option]
      if (!Object.keys(own.driver_opts).length) delete own.driver_opts
    }
    if (!Object.keys(own).length) (s.networks as Obj)[SANDBOX_NET] = null
  }
  const networks = isObj(doc.networks) ? doc.networks : {}
  delete networks[EGRESS_NET]
  const own = networks[SANDBOX_NET]
  if (isObj(own)) {
    const config = isObj(own.ipam) && Array.isArray(own.ipam.config) && isObj(own.ipam.config[0]) ? own.ipam.config[0] : null
    networks[SANDBOX_NET] = { ipam: { config: [{ subnet: config?.subnet, ip_range: config?.ip_range }] } }
  }
  // The name is not needed to take the gateway out; kept so that both directions are called alike
  void name
}
