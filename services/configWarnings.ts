import { parseHostMountRoots } from './hostMounts'
import { adminLoginEnabled } from './loginGuard'
import { openSignInWarning } from './allowlist'
import { publicPullOn } from './registryAccess'
import { backupWarnings } from './backup/config'
import { parseKeep } from './audit/retention'
import { parseSyslogUrl } from './audit/syslog'
import { modeOf } from './dockerFilter/p9mProxy'
import { isAddress, parseTarget } from './egress/addresses'
import { egressNet } from './egress/gateways'
import { settingsProblem } from './egress/settings'

/**
 * Local-dev defaults that must not survive into a publicly reachable
 * deployment. The dev stack (docker-compose.yml) and the e2e scripts rely on
 * these defaults, so they stay as defaults — but Purgatorium logs a clear
 * warning at startup whenever one is still in effect.
 */
export function insecureConfigWarnings(env: NodeJS.ProcessEnv = process.env): string[] {
  const warnings: string[] = []
  if (env.ADMIN_TOKEN === 'abc123' || env.ADMIN_TOKEN === 'change-me-to-a-strong-secret') {
    warnings.push('WARNING: ADMIN_TOKEN is set to a default/example value. Set a strong ADMIN_TOKEN before exposing Purgatorium publicly.')
  }
  if (env.SESSION_SECRET === 'change-me-to-a-long-random-string') {
    warnings.push('WARNING: SESSION_SECRET is set to the default placeholder. Set a long random SESSION_SECRET before exposing Purgatorium publicly.')
  }
  if (env.ADMIN_PASSWORD === 'change-me') {
    warnings.push('WARNING: ADMIN_PASSWORD is set to the default "change-me". Set a strong ADMIN_PASSWORD before exposing Purgatorium publicly.')
  }
  if (adminLoginEnabled(env)) {
    warnings.push('WARNING: ADMIN_LOGIN is on: the admin can sign in with a password. Turn it off (ADMIN_LOGIN=off) once you no longer need it.')
  }
  if (publicPullOn(env)) {
    // Older env.example files had it on, so it may be nobody's choice
    warnings.push('WARNING: REGISTRY_PUBLIC_PULL is on: anyone who reaches the registry can pull the sandboxes\' images without a login. Set it to false unless that is what you want.')
  }
  // The privileged dind runtime is gone; earlier Windows installs wrote sysbox,dind into .env
  const named = (v: string | undefined) => (v ?? '').split(',').some(n => n.trim().toLowerCase() === 'dind')
  for (const key of ['ALLOWED_RUNTIMES', 'DEFAULT_RUNTIME'] as const) {
    if (named(env[key])) warnings.push(`WARNING: ${key} names dind: the dind runtime was removed (its sandboxes ran privileged). Remove it from ${key}${key === 'DEFAULT_RUNTIME' ? ': until then it counts as auto' : ': it counts for nothing there'}.`)
  }
  warnings.push(...backupWarnings(env))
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

/** DOCKER_RULES=report or off: docker-filter lets through everything Purgatorium asks Docker. Null: enforced. */
export function dockerRulesWarning(env: NodeJS.ProcessEnv = process.env): string | null {
  const mode = modeOf(env.DOCKER_RULES)
  if (mode === 'enforce') return null
  const what = mode === 'report' ? 'refuses nothing Purgatorium asks Docker, it only logs what it would refuse' : 'checks nothing Purgatorium asks Docker'
  return `[security] WARNING: DOCKER_RULES=${mode}: docker-filter ${what} (a break-in into Purgatorium gives the host). Set DOCKER_RULES=enforce (or remove the line) once you no longer need it.`
}

/** Sandboxes made with the removed dind runtime: they keep running from their own compose file, privileged. Null: none. */
export function leftoverDindWarning(names: string[]): string | null {
  if (!names.length) return null
  const one = names.length === 1
  return `WARNING: ${one ? 'a sandbox still runs' : 'sandboxes still run'} on the removed dind runtime (privileged: root in one can reach the host), and ${one ? 'is' : 'are'} no longer updated: ${names.join(', ')}. To move ${one ? 'its' : 'their'} work to a new sandbox, export its app or archive it: a backup or a copy of a dind sandbox can only be restored into itself.`
}

/** HOST_MOUNT_ROOTS entries that are ignored, and a root of / (any host folder could be mounted). */
export function hostMountWarnings(env: NodeJS.ProcessEnv = process.env): string[] {
  const { roots, invalid } = parseHostMountRoots(env.HOST_MOUNT_ROOTS)
  const warnings: string[] = []
  if (invalid.length) warnings.push(`WARNING: HOST_MOUNT_ROOTS: ignored (not absolute, or with ..): ${invalid.join(', ')}`)
  if (roots.includes('/')) warnings.push('WARNING: HOST_MOUNT_ROOTS includes /: the admin can mount any folder of the whole host into a sandbox.')
  return warnings
}

/**
 * Settings Purgatorium refuses to start with: OIDC open to anyone without OIDC_ALLOW_ANYONE=true; and with an https
 * PUBLIC_URL (Purgatorium is public) default or example secrets.
 */
export function insecureConfigErrors(env: NodeJS.ProcessEnv = process.env): string[] {
  const errors: string[] = []
  if (openSignInWarning(env) && env.OIDC_ALLOW_ANYONE !== 'true') {
    errors.push(`OIDC sign-in is open to anyone with an account at ${env.OIDC_ISSUER}, who could create sandboxes: set OIDC_ALLOWED_DOMAINS or OIDC_ALLOWED_EMAILS, or OIDC_ALLOW_ANYONE=true if that is what you want.`)
  }
  if (!(env.PUBLIC_URL ?? '').startsWith('https://')) return errors
  if (env.ADMIN_TOKEN === 'abc123' || env.ADMIN_TOKEN === 'change-me-to-a-strong-secret') {
    errors.push('ADMIN_TOKEN is a default/example value; set a strong random ADMIN_TOKEN.')
  }
  if (!env.SESSION_SECRET || env.SESSION_SECRET === 'change-me-to-a-long-random-string') {
    errors.push('SESSION_SECRET is missing or the example value; set a long random SESSION_SECRET (a generated one would sign everyone out on every restart).')
  }
  if (env.ADMIN_PASSWORD === 'change-me' && adminLoginEnabled(env)) {
    errors.push('ADMIN_PASSWORD is the example value; set a strong ADMIN_PASSWORD (or ADMIN_LOGIN=off to turn the admin sign-in off).')
  }
  return errors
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

/** data/egress.json that cannot be read: what is in force meanwhile, and that nothing can be changed until it is saved. */
export function egressSettingsWarnings(): string[] {
  const problem = settingsProblem()
  return problem ? [`WARNING: ${problem}`] : []
}
