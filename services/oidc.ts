import * as client from 'openid-client'
import { signValue, verifyValue } from './session'

const FLOW_TTL_SEC = 600
/**
 * For one call to the provider (openid-client's own is 30 s). Finishing a sign-in may take two, and both must end before
 * the web stops waiting for the login service (OIDC_TIMEOUT_MS): it is the provider that is down then, not sign-in.
 */
const PROVIDER_TIMEOUT_S = 10

export class LoginError extends Error {}

/** site: where it began (ops.ts Site), the only one that may finish it */
interface Flow { site: string; verifier: string; state: string; nonce: string; exp: number }

/** The provider's discovered settings, and the environment's values they were asked with */
let configured: { of: string[]; config: Promise<client.Configuration> } | undefined

export function oidcEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!(env.OIDC_ISSUER && env.OIDC_CLIENT_ID && env.OIDC_CLIENT_SECRET)
}

export function providerName(env: NodeJS.ProcessEnv = process.env): string {
  return env.OIDC_PROVIDER_NAME ?? 'Google'
}

function config(env: NodeJS.ProcessEnv): Promise<client.Configuration> {
  const of = [env.OIDC_ISSUER!, env.OIDC_CLIENT_ID!, env.OIDC_CLIENT_SECRET!]
  if (!configured || configured.of.some((v, i) => v !== of[i])) {
    const issuer = new URL(of[0])
    // It holds for the later calls with this configuration too
    const options = { timeout: PROVIDER_TIMEOUT_S, ...(issuer.protocol === 'http:' ? { execute: [client.allowInsecureRequests] } : {}) }
    const asked = { of, config: client.discovery(issuer, of[1], of[2], undefined, options) }
    configured = asked
    asked.config.catch(() => { if (configured === asked) configured = undefined }) // retry discovery on the next login
  }
  return configured.config
}

/** Asks the provider for its settings, as the first sign-in would; rejects when it cannot be reached */
export async function checkIssuer(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  await config(env)
}

export async function beginLogin(site: string, redirectUri: string, env: NodeJS.ProcessEnv = process.env, now = Date.now()): Promise<{ url: string; flow: string }> {
  const cfg = await config(env)
  const verifier = client.randomPKCECodeVerifier()
  const state = client.randomState()
  const nonce = client.randomNonce()
  const url = client.buildAuthorizationUrl(cfg, {
    redirect_uri: redirectUri,
    // profile: the name, so the Hub can show owners by name
    scope: 'openid email profile',
    code_challenge: await client.calculatePKCECodeChallenge(verifier),
    code_challenge_method: 'S256',
    state,
    nonce
  })
  const flow = signValue({ site, verifier, state, nonce, exp: Math.floor(now / 1000) + FLOW_TTL_SEC }, env)
  return { url: url.href, flow }
}

/**
 * @param site the one the browser came back to
 * @param callbackUrl the callback as the provider sees it (its redirect URI + query)
 * @param allow null to let the e-mail in, else the message to refuse it with
 */
export async function finishLogin(site: string, callbackUrl: URL, flowValue: string | undefined, allow: (email: string) => string | null, env: NodeJS.ProcessEnv = process.env, now = Date.now()): Promise<{ email: string; name: string | null }> {
  const flow = verifyValue<Flow>(flowValue, env)
  // A flow cookie from before 0.26 names no site: that sign-in starts again
  if (!flow || flow.site !== site || flow.exp < Math.floor(now / 1000)) throw new LoginError('Sign-in expired, please try again')
  let claims: Record<string, unknown> | undefined
  try {
    const tokens = await client.authorizationCodeGrant(await config(env), callbackUrl, {
      pkceCodeVerifier: flow.verifier,
      expectedState: flow.state,
      expectedNonce: flow.nonce
    })
    claims = tokens.claims() as Record<string, unknown> | undefined
  } catch (err) {
    console.error('[oidc] code exchange failed:', err instanceof Error ? err.message : err)
    throw new LoginError('Sign-in failed, please try again')
  }
  const email = typeof claims?.email === 'string' ? claims.email.trim().toLowerCase() : ''
  if (!email) throw new LoginError('Your account has no e-mail address')
  if (!hasValidEmailShape(email)) throw new LoginError('Your account has no valid e-mail address')
  if (claims?.email_verified === false) throw new LoginError('Your e-mail address is not verified')
  const refusal = allow(email)
  if (refusal) throw new LoginError(refusal)
  const name = typeof claims?.name === 'string' && claims.name.trim() ? claims.name.trim() : null
  return { email, name }
}

/**
 * A provider that lets a user set an arbitrary "email" claim and omits
 * email_verified could otherwise hand out a sub like "admin", colliding with
 * the local admin account. Require the bare shape of an address: exactly one
 * '@' with a non-empty local part and domain part.
 */
function hasValidEmailShape(email: string): boolean {
  const parts = email.split('@')
  return parts.length === 2 && parts[0].length > 0 && parts[1].length > 0
}
