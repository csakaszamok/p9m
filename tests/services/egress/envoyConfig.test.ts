import { describe, it, expect } from 'vitest'
import fs from 'fs'
import yaml from 'js-yaml'
import { envoyConfig, PORTS, type GatewayMode } from '../../../services/egress/envoyConfig'
import { EGRESS_IMAGE } from '../../../services/egress/image'

const P = '10.214.0.2', K = '10.214.0.3'
const block: GatewayMode = { mode: 'block', privateOpen: false, careful: [] }
const monitor: GatewayMode = { mode: 'monitor', privateOpen: false, careful: ['10.0.0.0/8', '192.0.2.0/24'] }
const load = (g: GatewayMode) => yaml.load(envoyConfig(g, P, K)) as any
const listener = (c: any, name: string) => c.static_resources.listeners.find((l: any) => l.name === name)
const cluster = (c: any, name: string) => c.static_resources.clusters.find((x: any) => x.name === name)
/** The address and port a cluster sends to */
const target = (c: any, name: string) => {
  const s = cluster(c, name).load_assignment.endpoints[0].lb_endpoints[0].endpoint.address.socket_address
  return `${s.address}:${s.port_value}`
}
const chains = (l: any) => [...(l.filter_chains || []), ...(l.default_filter_chain ? [l.default_filter_chain] : [])]
const filter = (chain: any, name: string) => chain.filters.find((f: any) => f.name === name)?.typed_config
const proxy = (chain: any) => filter(chain, 'envoy.filters.network.tcp_proxy')

describe('envoyConfig', () => {
  it('puts Purgatorium\'s ports where the brief says', () => {
    expect(PORTS).toEqual({ authz: 9001, log: 9002, inside: 9003, dns: 53 })
  })

  it('listens for the sandbox\'s TCP on 15001: the original address, then the TLS name, waiting 1 s at most', () => {
    for (const g of [block, monitor]) {
      const out = listener(load(g), 'out')
      expect(out.address.socket_address.port_value).toBe(15001)
      expect(out.listener_filters.map((f: any) => f.name)).toEqual([
        'envoy.filters.listener.original_dst', 'envoy.filters.listener.tls_inspector'])
      expect(out.listener_filters_timeout).toBe('1s')
      expect(out.continue_on_listener_filters_timeout).toBe(true)
    }
  })

  it('asks Purgatorium first on every chain, closed when it does not answer in 2 s', () => {
    for (const g of [block, monitor]) {
      const c = load(g)
      const all = chains(listener(c, 'out'))
      expect(all.length).toBeGreaterThan(0)
      for (const chain of all) {
        expect(chain.filters.map((f: any) => f.name)).toEqual(['envoy.filters.network.ext_authz', 'envoy.filters.network.tcp_proxy'])
        const a = filter(chain, 'envoy.filters.network.ext_authz')
        expect(a.failure_mode_allow).toBe(false)
        expect(a.include_tls_session).toBe(true)
        expect(a.grpc_service.timeout).toBe('2s')
        expect(target(c, a.grpc_service.envoy_grpc.cluster_name)).toBe(`${P}:9001`)
        expect(cluster(c, proxy(chain).cluster).type).toBe('ORIGINAL_DST')
      }
    }
  })

  it('block: one chain, which connects only after the decision', () => {
    const all = chains(listener(load(block), 'out'))
    expect(all).toHaveLength(1)
    expect(all[0].filter_chain_match).toBeUndefined()
    expect(proxy(all[0]).upstream_connect_mode).toBe('ON_DOWNSTREAM_DATA')
    expect(proxy(all[0]).max_early_data_bytes).toBe(65536)
  })

  it('monitor: the careful ranges wait for the decision, the rest connects at once', () => {
    const out = listener(load(monitor), 'out')
    expect(out.filter_chains).toHaveLength(1)
    const careful = out.filter_chains[0]
    expect(careful.filter_chain_match.prefix_ranges).toEqual([
      { address_prefix: '10.0.0.0', prefix_len: 8 }, { address_prefix: '192.0.2.0', prefix_len: 24 }])
    expect(proxy(careful).upstream_connect_mode).toBe('ON_DOWNSTREAM_DATA')
    expect(proxy(careful).max_early_data_bytes).toBe(65536)
    const rest = out.default_filter_chain
    expect(rest.filter_chain_match).toBeUndefined()
    expect(proxy(rest).upstream_connect_mode).toBeUndefined()
    expect(proxy(rest).max_early_data_bytes).toBeUndefined()
  })

  it('monitor with private open: only the ranges the caller gives wait, none added here', () => {
    const never = ['198.51.100.7/32']
    const out = listener(load({ mode: 'monitor', privateOpen: true, careful: never }), 'out')
    expect(out.filter_chains[0].filter_chain_match.prefix_ranges).toEqual([{ address_prefix: '198.51.100.7', prefix_len: 32 }])
  })

  it('monitor with nothing careful: everything connects at once', () => {
    const out = listener(load({ mode: 'monitor', privateOpen: true, careful: [] }), 'out')
    expect(out.filter_chains || []).toHaveLength(0)
    expect(proxy(out.default_filter_chain).upstream_connect_mode).toBeUndefined()
  })

  it('a bare address in careful is one address', () => {
    const out = listener(load({ mode: 'monitor', privateOpen: false, careful: ['203.0.113.9'] }), 'out')
    expect(out.filter_chains[0].filter_chain_match.prefix_ranges).toEqual([{ address_prefix: '203.0.113.9', prefix_len: 32 }])
  })

  it('refuses a careful entry that is not an IPv4 address or range', () => {
    for (const bad of ['::1/128', '2001:db8::/32', 'example.com', '10.0.0.0/33', '10.0.0/8', '256.0.0.1', '10.0.0.0/', ''])
      expect(() => envoyConfig({ mode: 'monitor', privateOpen: false, careful: [bad] }, P, K), bad).toThrow()
  })

  it('logs every connection to Purgatorium\'s log port as "out"', () => {
    for (const g of [block, monitor]) {
      const c = load(g)
      for (const chain of chains(listener(c, 'out'))) {
        const logs = proxy(chain).access_log
        expect(logs).toHaveLength(1)
        const t = logs[0].typed_config
        expect(t['@type']).toBe('type.googleapis.com/envoy.extensions.access_loggers.grpc.v3.TcpGrpcAccessLogConfig')
        expect(t.common_config.log_name).toBe('out')
        expect(target(c, t.common_config.grpc_service.envoy_grpc.cluster_name)).toBe(`${P}:9002`)
      }
    }
  })

  it('logs a connection when it connects and every minute while open, not only when it closes', () => {
    for (const g of [block, monitor]) {
      for (const chain of chains(listener(load(g), 'out'))) {
        expect(proxy(chain).access_log_options).toEqual({ flush_access_log_on_connected: true, access_log_flush_interval: '60s' })
        // The deprecated fields beside access_log_options make Envoy refuse the configuration
        expect(proxy(chain)).not.toHaveProperty('flush_access_log_on_connected')
        expect(proxy(chain)).not.toHaveProperty('access_log_flush_interval')
      }
    }
  })

  it('passes DNS (UDP and TCP) and egress.p9m on to Purgatorium; no admin listener', () => {
    const c = load(block)
    const ls = c.static_resources.listeners
    const at = (port: number, protocol: string) => ls.filter((l: any) =>
      l.address.socket_address.port_value === port && (l.address.socket_address.protocol || 'TCP') === protocol)
    const [udp] = at(15053, 'UDP')
    const udpProxy = udp.listener_filters[0].typed_config
    expect(udpProxy['@type']).toBe('type.googleapis.com/envoy.extensions.filters.udp.udp_proxy.v3.UdpProxyConfig')
    expect(target(c, udpProxy.matcher.on_no_match.action.typed_config.cluster)).toBe(`${P}:53`)
    const [tcp] = at(15053, 'TCP')
    expect(target(c, proxy(tcp.filter_chains[0]).cluster)).toBe(`${P}:53`)
    const [inside] = at(15080, 'TCP')
    const http = filter(inside.filter_chains[0], 'envoy.filters.network.http_connection_manager')
    const hosts = http.route_config.virtual_hosts
    const to = (h: any) => target(c, h.routes[0].route.cluster)
    expect(hosts.map((h: any) => [h.domains, to(h)])).toEqual([[['keys.p9m', 'keys.p9m:80'], `${K}:9003`], [['*'], `${P}:9003`]])
    // A clone of a large repository takes longer than any limit; a silence ends it
    expect([hosts.map((h: any) => h.routes[0].route.timeout), http.stream_idle_timeout]).toEqual([['0s', '0s'], '600s'])
    // The web takes few connections from one gateway (inside.ts): none stays open for nothing
    for (const name of ['inside', 'keys']) expect(Object.values<any>(cluster(c, name).typed_extension_protocol_options)[0].common_http_protocol_options, name).toEqual({ max_requests_per_connection: 1 })
    expect(ls.map((l: any) => l.address.socket_address.port_value).sort()).toEqual([15001, 15053, 15053, 15080])
    expect(c.admin).toBeUndefined()
  })

  it('caps the connections a sandbox holds open at once', () => {
    const [m] = load(block).overload_manager.resource_monitors
    expect(m.name).toBe('envoy.resource_monitors.global_downstream_max_connections')
    expect(m.typed_config.max_active_downstream_connections).toBe(10000)
  })
})

describe('EGRESS_IMAGE', () => {
  it('is the version in images/egress/VERSION', () => {
    const v = fs.readFileSync(new URL('../../../images/egress/VERSION', import.meta.url), 'utf8').trim()
    expect(EGRESS_IMAGE).toBe(`ghcr.io/csakaszamok/p9m-egress:${v}`)
  })
})
