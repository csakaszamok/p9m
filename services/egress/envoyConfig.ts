import yaml from 'js-yaml'

/** careful: the ranges that wait for the decision in monitor mode (the caller's: private ones, the host's, the never list) */
export interface GatewayMode { mode: 'block' | 'monitor'; privateOpen: boolean; careful: string[] }

/** Purgatorium's ports on egress-net */
export const PORTS = { authz: 9001, log: 9002, inside: 9003, dns: 53 }

/** How often the gateway logs an open connection, in seconds; it logs one also when it connects and when it closes */
export const LOG_EVERY_S = 60

/** The gateway's own ports; entry.sh's nftables rules send the sandbox's traffic to them */
const OUT = 15001, DNS = 15053, INSIDE = 15080

const type = (name: string) => `type.googleapis.com/${name}`
const at = (address: string, port: number, protocol?: 'UDP') =>
  ({ socket_address: { ...(protocol ? { protocol } : {}), address, port_value: port } })

function cluster(name: string, address: string, port: number, grpc = false) {
  return {
    name,
    type: 'STATIC',
    connect_timeout: '1s',
    ...(grpc ? {
      typed_extension_protocol_options: {
        'envoy.extensions.upstreams.http.v3.HttpProtocolOptions': {
          '@type': type('envoy.extensions.upstreams.http.v3.HttpProtocolOptions'),
          explicit_http_config: { http2_protocol_options: {} },
        },
      },
    } : {}),
    load_assignment: { cluster_name: name, endpoints: [{ lb_endpoints: [{ endpoint: { address: at(address, port) } }] }] },
  }
}

const tcpProxy = (stat_prefix: string, cluster: string, extra: object = {}) => ({
  name: 'envoy.filters.network.tcp_proxy',
  typed_config: { '@type': type('envoy.extensions.filters.network.tcp_proxy.v3.TcpProxy'), stat_prefix, cluster, ...extra },
})

/** A chain of the out listener: Purgatorium decides first; waiting, it connects only once the client has spoken */
function outChain(waiting: boolean) {
  return {
    filters: [
      {
        name: 'envoy.filters.network.ext_authz',
        typed_config: {
          '@type': type('envoy.extensions.filters.network.ext_authz.v3.ExtAuthz'),
          stat_prefix: 'authz',
          transport_api_version: 'V3',
          include_tls_session: true,
          failure_mode_allow: false,
          grpc_service: { envoy_grpc: { cluster_name: 'authz' }, timeout: '2s' },
        },
      },
      tcpProxy('out', 'original', {
        // ext_authz asks at the client's first bytes; connecting at once (the default) would reach the server before
        // the decision
        ...(waiting ? { upstream_connect_mode: 'ON_DOWNSTREAM_DATA', max_early_data_bytes: 65536 } : {}),
        // Without these Envoy logs a connection only when it closes: one open for hours was not seen for hours
        access_log_options: { flush_access_log_on_connected: true, access_log_flush_interval: `${LOG_EVERY_S}s` },
        access_log: [{
          name: 'envoy.access_loggers.tcp_grpc',
          typed_config: {
            '@type': type('envoy.extensions.access_loggers.grpc.v3.TcpGrpcAccessLogConfig'),
            common_config: { log_name: 'out', transport_api_version: 'V3', grpc_service: { envoy_grpc: { cluster_name: 'log' } } },
          },
        }],
      }),
    ],
  }
}

const OCTET = '(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])'
const CIDR = new RegExp(`^(${OCTET}(\\.${OCTET}){3})(/(3[0-2]|[12]?[0-9]))?$`)

/** The gateway has no IPv6: anything but an IPv4 address or range is the caller's mistake */
function prefixRange(cidr: string) {
  const m = CIDR.exec(cidr)
  if (!m) throw new Error(`not an IPv4 address or range: ${JSON.stringify(cidr)}`)
  return { address_prefix: m[1], prefix_len: m[6] === undefined ? 32 : Number(m[6]) }
}

/** Envoy's configuration (YAML) for a gateway; purgatorium: its address on egress-net */
export function envoyConfig(g: GatewayMode, purgatorium: string): string {
  const out: Record<string, unknown> = {
    name: 'out',
    address: at('0.0.0.0', OUT),
    listener_filters_timeout: '1s',
    continue_on_listener_filters_timeout: true,
    listener_filters: [
      { name: 'envoy.filters.listener.original_dst', typed_config: { '@type': type('envoy.extensions.filters.listener.original_dst.v3.OriginalDst') } },
      { name: 'envoy.filters.listener.tls_inspector', typed_config: { '@type': type('envoy.extensions.filters.listener.tls_inspector.v3.TlsInspector') } },
    ],
  }
  if (g.mode === 'block') out.filter_chains = [outChain(true)]
  else {
    // Monitor: connecting at once lets servers that speak first work; what may be refused still waits
    if (g.careful.length) out.filter_chains = [{ filter_chain_match: { prefix_ranges: g.careful.map(prefixRange) }, ...outChain(true) }]
    out.default_filter_chain = outChain(false)
  }
  const config = {
    static_resources: {
      listeners: [
        out,
        {
          name: 'dns_udp',
          address: at('0.0.0.0', DNS, 'UDP'),
          listener_filters: [{
            name: 'envoy.filters.udp_listener.udp_proxy',
            typed_config: {
              '@type': type('envoy.extensions.filters.udp.udp_proxy.v3.UdpProxyConfig'),
              stat_prefix: 'dns',
              // Envoy warns at start that matcher is work in progress; the only other way, cluster, is deprecated
              matcher: {
                on_no_match: {
                  action: { name: 'route', typed_config: { '@type': type('envoy.extensions.filters.udp.udp_proxy.v3.Route'), cluster: 'dns' } },
                },
              },
            },
          }],
        },
        { name: 'dns_tcp', address: at('0.0.0.0', DNS), filter_chains: [{ filters: [tcpProxy('dns_tcp', 'dns')] }] },
        { name: 'inside', address: at('0.0.0.0', INSIDE), filter_chains: [{ filters: [tcpProxy('inside', 'inside')] }] },
      ],
      clusters: [
        { name: 'original', type: 'ORIGINAL_DST', lb_policy: 'CLUSTER_PROVIDED', connect_timeout: '10s' },
        cluster('authz', purgatorium, PORTS.authz, true),
        cluster('log', purgatorium, PORTS.log, true),
        cluster('dns', purgatorium, PORTS.dns),
        cluster('inside', purgatorium, PORTS.inside),
      ],
    },
    // Each connection costs Envoy memory and Purgatorium a question: a program that opens them without end stops here
    overload_manager: {
      resource_monitors: [{
        name: 'envoy.resource_monitors.global_downstream_max_connections',
        typed_config: {
          '@type': type('envoy.extensions.resource_monitors.downstream_connections.v3.DownstreamConnectionsConfig'),
          max_active_downstream_connections: 10000,
        },
      }],
    },
  }
  return yaml.dump(config, { lineWidth: -1 })
}
