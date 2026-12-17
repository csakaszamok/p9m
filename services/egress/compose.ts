import yaml from 'js-yaml'
import { isAddress } from './addresses'

/** The gateway's service in a sandbox's compose file */
export const GATEWAY_SERVICE = 'egress'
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

/** The sandbox's own /28 (its default network's subnet): .3 the gateway, .4 socat. Null without one. */
export function sandboxAddressesIn(text: string): { gateway: string; socat: string } | null {
  const subnet = load(text)?.networks?.default?.ipam?.config?.[0]?.subnet
  if (typeof subnet !== 'string') return null
  const m = /^(\d+\.\d+\.\d+)\.(\d+)\/28$/.exec(subnet)
  if (!m || !isAddress(subnet) || Number(m[2]) % 16 !== 0) return null
  const base = Number(m[2])
  return { gateway: `${m[1]}.${base + 3}`, socat: `${m[1]}.${base + 4}` }
}
