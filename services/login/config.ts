import { adminLoginEnabled } from '../adminLogin'
import { signInLists } from '../allowlist'

/**
 * The sign-in's settings, checked at p9m-login's start: the web does not have them. The dev stack (docker-compose.yml)
 * and the e2e scripts rely on the example values, so those stay possible on http, with a warning.
 */

export function loginConfigWarnings(env: NodeJS.ProcessEnv = process.env): string[] {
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
  return warnings
}

/** A line for the startup log when OIDC is on and no list limits it, else null. */
export function openSignInWarning(env: NodeJS.ProcessEnv = process.env): string | null {
  const oidc = env.OIDC_ISSUER && env.OIDC_CLIENT_ID && env.OIDC_CLIENT_SECRET
  const { domains, emails } = signInLists(env)
  if (!oidc || domains.size || emails.size) return null
  return `[auth] anyone with an account at ${env.OIDC_ISSUER} can sign in and create sandboxes: set OIDC_ALLOWED_DOMAINS or OIDC_ALLOWED_EMAILS to limit it`
}

/**
 * Settings p9m-login refuses to start with: OIDC open to anyone without OIDC_ALLOW_ANYONE=true; and with an https
 * PUBLIC_URL (Purgatorium is public) default or example secrets.
 */
export function loginConfigErrors(env: NodeJS.ProcessEnv = process.env): string[] {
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
