/** egress-net, where the gateways ask Purgatorium: EGRESS_NET is the first two numbers of its /16 (docker-compose.yml). */
/** keys: where p9m-keys is (services/keys); a gateway may open the ports of Purgatorium there too (images/egress/entry.sh) */
export interface EgressNet { cidr: string; bridge: string; purgatorium: string; keys: string }

const DEFAULT = '10.214'
const OCTET = '(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)'
const TWO_OCTETS = new RegExp(`^${OCTET}\\.${OCTET}$`)

/** Throws for anything but two octets, and for 192.168 (nothing of Purgatorium's goes there). */
export function egressNet(env: NodeJS.ProcessEnv = process.env): EgressNet {
  const raw = env.EGRESS_NET?.trim() || DEFAULT
  if (!TWO_OCTETS.test(raw) || raw === '192.168') throw new Error(`EGRESS_NET "${raw}" is not the first two numbers of an IPv4 /16 (such as ${DEFAULT}), or is 192.168`)
  return { cidr: `${raw}.0.0/16`, bridge: `${raw}.0.1`, purgatorium: `${raw}.0.2`, keys: `${raw}.0.3` }
}
