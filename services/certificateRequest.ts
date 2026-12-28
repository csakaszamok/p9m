import type { Principal } from './principal'
import { login } from './login/index'
import { getOwnedMeta } from './access'
import { throwSignIn } from './login/asCaller'

/** A route's body that says which device, and of which user or for which sandbox, a certificate or an invitation is for; a refusal as a Response */
export async function certificateFor(req: Request, p: Principal): Promise<{ name: string; owner?: string; sandbox?: string; program?: true } | Response> {
  if (p.via === 'token') return Response.json({ error: 'A personal access token cannot make a certificate: sign in in the browser' }, { status: 403 })
  const { name, owner, sandbox, program = false } = (await req.json().catch(() => null) ?? {}) as { name?: unknown; owner?: unknown; sandbox?: unknown; program?: unknown }
  if (typeof name !== 'string' || name.length > 200) return Response.json({ error: 'name must be 1-40 characters: the device it is for' }, { status: 400 })
  if (owner !== undefined && (typeof owner !== 'string' || !owner || owner.length > 320)) return Response.json({ error: 'owner must be a user: admin or an e-mail address' }, { status: 400 })
  if (owner !== undefined && p.role !== 'admin') return Response.json({ error: 'Only the admin makes a certificate for another user' }, { status: 403 })
  // Never one for everything in its place: whoever asked for a program's thinks it can do less
  if (typeof program !== 'boolean' || (program && (sandbox === undefined || sandbox === null))) return Response.json({ error: 'program must be true or false, and true only with a sandbox: the one the program works in' }, { status: 400 })
  if (sandbox === undefined || sandbox === null) return { name, ...(owner !== undefined ? { owner } : {}) }
  if (typeof sandbox !== 'string') return Response.json({ error: 'sandbox must be the name of a sandbox' }, { status: 400 })
  if (owner !== undefined) return Response.json({ error: 'Give an owner or a sandbox: a certificate for a sandbox belongs to the sandbox\'s owner' }, { status: 400 })
  // Its owner's, who can revoke it then, also when the admin makes it
  let of: { name: string; owner: string }
  try { of = await getOwnedMeta(p, sandbox) } catch (err) { throwSignIn(err); return Response.json({ error: `Sandbox not found: ${sandbox}` }, { status: 404 }) }
  return { name, sandbox: of.name, ...(program ? { program } : {}), ...(of.owner !== p.sub ? { owner: of.owner } : {}) }
}

/** The code of an invitation link, as its page sends it; null: nothing that could be one */
export async function invitationCode(req: Request): Promise<string | null> {
  const { code } = (await req.json().catch(() => null) ?? {}) as { code?: unknown }
  return typeof code === 'string' && /^[A-Za-z0-9_-]{43}$/.test(code) ? code : null
}

const NO_STORE = { 'cache-control': 'no-store' }
export const secretJson = (body: unknown, status = 200): Response => Response.json(body, { status, headers: NO_STORE })

/** 410 and not 404: Traefik puts its own page in place of every 404 */
export const invitationOver = (): Response => secretJson({ error: 'This link does not work: it was used already, it is older than 24 hours, or it was cancelled' }, 410)

/** What an invitation still open is for; null: none */
export async function openInvitation(req: Request) {
  const code = await invitationCode(req)
  return code === null ? null : login().call('invitations.look', { code })
}
