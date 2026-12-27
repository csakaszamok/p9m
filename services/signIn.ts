import { LoginDownError } from './login/client'
import { shownNow } from './login/context'
import { login } from './login/index'
import { CallRefused, type LoginOps, type Site } from './login/ops'
import { adminSignInEvent, oidcSignInFailed } from './loginEvents'

/**
 * Signing in, for Purgatorium's own pages and the Hub's: each asks the login service once and never again, for an
 * answer that was lost may have signed someone in. Down, it is LoginDownError, a 503.
 */

/** The admin's password: the cookie's value, or what to tell the browser. Both are in the logs already */
export async function adminSignIn(address: string, form: URLSearchParams, site: 'admin' | 'hub'): Promise<{ cookie: string } | { refused: string }> {
  const user = form.get('username') ?? '', password = form.get('password') ?? ''
  let r: LoginOps['adminSignIn']['out']
  try {
    r = await login().call('adminSignIn', { user, password, address, site, ...shownNow() })
  } catch (err) {
    if (!(err instanceof CallRefused)) throw err
    // Too long for the login service: it is no one's password
    r = { ok: false, why: user && user === process.env.ADMIN_USER ? 'bad password' : 'unknown user' }
  }
  const refused = adminSignInEvent(address, user, r)
  return r.ok ? { cookie: r.cookie } : { refused: refused! }
}

const FAILED = 'Sign-in failed, please try again'

/** The provider's callback: who it is, or what to tell the browser (in the logs already) */
export async function oidcFinish(address: string, a: { site: Site; query: string; flow?: string }): Promise<Extract<LoginOps['oidc.finish']['out'], { ok: true }> | { ok: false; message: string }> {
  try {
    const r = await login().call('oidc.finish', { ...a, ...shownNow() })
    if (!r.ok) oidcSignInFailed(address, r.message)
    return r
  } catch (err) {
    if (err instanceof LoginDownError) throw err
    oidcSignInFailed(address, err instanceof Error ? err.message : String(err))
    return { ok: false, message: FAILED }
  }
}
