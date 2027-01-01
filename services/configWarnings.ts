import { parseHostMountRoots, WHOLE_ROOT } from './hostMounts'
import { publicPullOn } from './registryAccess'
import { archiveKeepWarnings } from './archiveKeep'
import { backupWarnings } from './backup/config'
import { metricsWarnings } from './metrics/settings'
import { parseKeep } from './audit/retention'
import { parseSyslogUrl } from './audit/syslog'
import { isAddress, parseTarget } from './egress/addresses'
import { egressNet, firewallOn } from './egress/gateways'
import { settingsProblem } from './egress/settings'
import { linkDomain, linkProblem } from './link'

export { dockerRulesWarning, gvisorHint, leftoverDindWarning } from './dockerWarnings'

/** Settings that open more than most servers want, or count for nothing any more. The sign-in's: login/config.ts, in p9m-login. */
export function insecureConfigWarnings(env: NodeJS.ProcessEnv = process.env): string[] {
  const warnings: string[] = []
  if (publicPullOn(env)) {
    // Older env.example files had it on, so it may be nobody's choice
    warnings.push('WARNING: REGISTRY_PUBLIC_PULL is on: anyone who reaches the registry can pull the sandboxes\' images without a login. Set it to false unless that is what you want.')
  }
  // The privileged dind runtime is gone; earlier Windows installs wrote sysbox,dind into .env
  const named = (v: string | undefined) => (v ?? '').split(',').some(n => n.trim().toLowerCase() === 'dind')
  for (const key of ['ALLOWED_RUNTIMES', 'DEFAULT_RUNTIME'] as const) {
    if (named(env[key])) warnings.push(`WARNING: ${key} names dind: the dind runtime was removed (its sandboxes ran privileged). Remove it from ${key}${key === 'DEFAULT_RUNTIME' ? ': until then it counts as auto' : ': it counts for nothing there'}.`)
  }
  warnings.push(...backupWarnings(env), ...archiveKeepWarnings(env), ...metricsWarnings(env))
  const link = linkProblem(env)
  if (link) warnings.push(`WARNING: LINK_DOMAIN: ${link}: no sandbox reaches another server through the link.`)
  else if (linkDomain(env) && !firewallOn(env)) warnings.push('WARNING: LINK_DOMAIN needs the egress firewall, which tells the sandboxes where the other server\'s names are: with EGRESS_FIREWALL=off none reaches them.')
  return warnings
}

/** AUDIT_KEEP that is not a duration or forever, and AUDIT_LOG=off. */
export function auditWarnings(env: NodeJS.ProcessEnv = process.env): string[] {
  const warnings: string[] = []
  if (parseKeep(env.AUDIT_KEEP).invalid) warnings.push(`WARNING: AUDIT_KEEP: "${env.AUDIT_KEEP}" is not a duration: 365d is used.`)
  const syslog = parseSyslogUrl(env.AUDIT_SYSLOG)
  // A user and password in the value stay out of the log: all from after scheme:// (or from the start) up to the
  // last @ is masked, whatever it holds
  const shown = (env.AUDIT_SYSLOG ?? '').replace(/^((?:[a-z][a-z0-9+.-]*:)?\/\/)?[\s\S]*@/i, (_m, scheme?: string) => `${scheme ?? ''}***@`)
  if (syslog && 'error' in syslog) warnings.push(`WARNING: AUDIT_SYSLOG: "${shown}" is not udp://, tcp:// or tls:// with a host and a port: nothing is forwarded.`)
  if ((env.AUDIT_LOG ?? '').trim().toLowerCase() === 'off') warnings.push('WARNING: AUDIT_LOG is off: nothing records who does what on this server.')
  return warnings
}

/** HOST_MOUNT_ROOTS entries that are ignored, and /, which is not taken. Those that hold Purgatorium's own folder the executor and docker-filter name: they can ask Docker. */
export function hostMountWarnings(env: NodeJS.ProcessEnv = process.env): string[] {
  const { invalid, whole } = parseHostMountRoots(env.HOST_MOUNT_ROOTS)
  const warnings: string[] = []
  if (invalid.length) warnings.push(`WARNING: HOST_MOUNT_ROOTS: ignored (not absolute, or with ..): ${invalid.join(', ')}`)
  if (whole) warnings.push(`WARNING: ${WHOLE_ROOT}`)
  return warnings
}

/**
 * The egress firewall's settings: a bad EGRESS_NET (no sandbox gets a gateway), and HOST_ADDRESSES entries that are not
 * an IPv4 address or range without a port (left out: those addresses are not kept private).
 */
export function egressWarnings(env: NodeJS.ProcessEnv = process.env): string[] {
  const warnings = [...egressNet(env).warnings]
  const bad = (env.HOST_ADDRESSES ?? '').split(',').map(e => e.trim()).filter(Boolean).filter(e => {
    const t = parseTarget(e)
    return !t || t.port !== undefined || !isAddress(t.host)
  })
  if (bad.length) warnings.push(`WARNING: HOST_ADDRESSES: left out, not an IPv4 address or range without a port: ${bad.join(', ')}. They are not kept for the admin: an owner could allow such an address of the host like any other.`)
  return warnings
}

/**
 * The firewall works and HOST_ADDRESSES holds no address (empty, or none of its entries is one): the host's own public
 * addresses are not known, so they are treated as any address outside. Said at the start (startEgressServer) when the
 * firewall is active; null otherwise.
 */
export function hostAddressesWarning(env: NodeJS.ProcessEnv = process.env): string | null {
  const good = (env.HOST_ADDRESSES ?? '').split(',').map(e => e.trim()).filter(Boolean).some(e => {
    const t = parseTarget(e)
    return !!t && t.port === undefined && isAddress(t.host)
  })
  return good ? null : "WARNING: HOST_ADDRESSES is empty: the host's own public addresses are not known, and are treated as ordinary addresses outside (an owner can allow them, and monitor mode lets a sandbox reach them); only its private ones are kept for the admin. This is a best effort: run setup.sh again, or set HOST_ADDRESSES in .env to the host's addresses (comma-separated), then docker compose up -d."
}

/**
 * Gateways whose address on egress-net is outside EGRESS_NET: it was changed after they were made. Their address is
 * fixed in their compose file; Purgatorium does not move them, and nothing of theirs is answered. A bad EGRESS_NET is
 * egressWarnings'.
 */
export function egressNetMovedWarnings(env: NodeJS.ProcessEnv, gateways: Array<{ name: string; ip: string }>): string[] {
  const n = egressNet(env)
  if (n.warnings.length) return []
  const two = n.via.split('.').slice(0, 2).join('.') + '.'
  const out = gateways.filter(g => !g.ip.startsWith(two)).map(g => g.name).sort()
  if (!out.length) return []
  return [`WARNING: EGRESS_NET is ${two}0.0/16, but the gateways of ${out.length} sandbox(es) have their address elsewhere (${out.slice(0, 20).join(', ')}${out.length > 20 ? ', …' : ''}): it was changed after they were made, which is not supported. Their outgoing traffic is refused, or they cannot start. Set EGRESS_NET back to what it was, then docker compose up -d.`]
}

/** data/egress.json that cannot be read: what is in force meanwhile, and that nothing can be changed until it is saved. */
export function egressSettingsWarnings(): string[] {
  const problem = settingsProblem()
  return problem ? [`WARNING: ${problem}`] : []
}
