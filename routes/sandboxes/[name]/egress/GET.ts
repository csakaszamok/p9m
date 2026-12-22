import { egressViewRead } from '../../../../services/egress/view'
import { egressRoute } from '../../../../services/egress/route'
import { audited } from '../../../../services/audit/audited'

export const openapi = {
  mcp: { name: 'get_sandbox_egress' },
  summary: "A sandbox's outgoing traffic: its rules, what was refused and waits, where it talked to",
  description: 'filtered: yes; no-gateway (an admin took it off the gateway); off (the firewall is off on this server); not-yet (made before the firewall); runtime (its runtime has no gateway): then nothing here is in force. off_why: with off, to an admin only, why the firewall is off. mode: block (only what is allowed gets out) or monitor (all gets out but private addresses, and is seen). entries: what is allowed beside the base list (port: that port only; none: 80 and 443; until: it runs out then; by_admin: an admin made it; ping: true: ping to that host passes, which only an admin allows, and no connection). waiting: what was refused, newest first (needs: owner, or admin for a private address; was: removed or expired: it was allowed before, count 0 until it is tried again). refused: what the owner or an admin refused by hand, the newest first (at: when; count and last: the tries since): it does not wait, so ask for it again only with a reason they have not seen. When a connection fails, look here, ask for the address with request_sandbox_egress, and tell the user. may: what the caller may change (only in the web UI, signed in). dropped: what the gateway dropped by its own rules in the last 24 hours, newest first: ping (protocol icmp), UDP other than DNS (udp, with its port), other protocols (other); per address, with the names the sandbox looked up for it, count and last. Ping passes only to what an admin allowed it to (an entry with ping: true; ask the user to ask their admin); UDP and other protocols never pass (only Firewall off, which an admin sets). Left out when the gateway could not be read.',
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: '{ filtered, off_why?, mode, private_open, base_list: { on, entries }, entries, waiting, refused: [{ host, port?, at, count, last?, needs, folded? }], destinations, may: { change, monitor, admin }, dropped?: [{ protocol, address, port?, names?, count, last }] }' },
    401: { description: 'Unauthorized' },
    404: { description: 'Sandbox not found' },
  },
}

export default audited('GET sandboxes/[name]/egress', async (req: Request): Promise<Response> =>
  egressRoute(req, 'open', async (name, p, runtime) => Response.json(await egressViewRead(name, runtime, p))))
