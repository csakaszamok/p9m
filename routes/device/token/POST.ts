import { redeemDevice } from '../../../services/deviceAuth'
import { issueProjectLink, projectLinkAnswer, stillTheOne } from '../../../services/projectLink'
import { createCreatorToken, resolveToken, revokeToken } from '../../../services/tokens'
import { rawNameOf } from '../../../services/naming'
import type { Principal } from '../../../services/principal'
import { addSandboxKey, moveClaudeCodeKeys } from '../../../services/sandboxKeys'
import { sandboxOwner } from '../../../services/sandboxSsh'
import { MAX_SSH_KEY } from '../../../services/sshKeys'
import { isAdminOwner } from '../../../services/allowlist'
import { audited } from '../../../services/audit/audited'
import { addAuditDetail, setAuditActor, setAuditTarget } from '../../../services/audit/context'

export const openapi = {
  // No auth: the device code and the confirmation code (both in the body, never a URL) are the secret
  mcp: false,
  summary: 'Hand in the confirmation code the user got on the approval page: a single-use link to the .p9m folder',
  tags: ['device'],
  responses: {
    200: { description: '{ status: approved, sandbox, name, url, expires_in, command, context_commands }, once; name: the sandbox as the user knows it (in its addresses, in /p9m:init). For a desktop request: { status: approved, token, expires_at, name }, once: a creator token. previous_token (optional): the desktop\'s old creator token, which the new one replaces, keeping its sandboxes. A desktop request for a sandbox (to open it): previous_token is required, the new token reaches that sandbox too, ssh_key (optional, the desktop\'s public key) gets into it, and the answer adds sandbox (its full name)' },
    400: { description: 'device_code or code missing, previous_token or ssh_key not a string, ssh_key not a public key or over 8192 bytes, a desktop request for a sandbox without the desktop\'s own previous_token, or { status: wrong, tries_left }: not the code (5 wrong ones end the request)' },
    403: { description: '{ status: denied }' },
    409: { description: '{ status: pending }: not approved yet' },
    410: { description: '{ status: expired }: unknown, expired, used, too many wrong codes, or the sandbox was deleted since the approval (also when there is a new one of its name)' },
  },
}

const headers = { 'Cache-Control': 'no-store' }

export default audited('POST device/token', async (req: Request): Promise<Response> => {
  let body: unknown
  try { body = await req.json() } catch { body = null }
  const { device_code, code, previous_token, ssh_key } = (body ?? {}) as { device_code?: unknown; code?: unknown; previous_token?: unknown; ssh_key?: unknown }
  if (typeof device_code !== 'string' || !device_code) return Response.json({ error: 'device_code is required' }, { status: 400, headers })
  if (typeof code !== 'string' || !code.trim()) return Response.json({ error: 'code is required: the confirmation code the approval page showed' }, { status: 400, headers })
  if (previous_token !== undefined && typeof previous_token !== 'string') return Response.json({ error: 'previous_token must be a string' }, { status: 400, headers })
  if (ssh_key !== undefined && typeof ssh_key !== 'string') return Response.json({ error: 'ssh_key must be a string' }, { status: 400, headers })
  if (typeof ssh_key === 'string' && Buffer.byteLength(ssh_key) > MAX_SSH_KEY) return Response.json({ error: `ssh_key: longer than ${MAX_SSH_KEY} bytes` }, { status: 400, headers })
  const r = redeemDevice(device_code, code)
  if (r.status === 'expired') return Response.json(r, { status: 410, headers })
  if (r.status === 'denied') return Response.json(r, { status: 403, headers })
  if (r.status === 'pending') return Response.json(r, { status: 409, headers })
  if (r.status === 'wrong') return Response.json(r, { status: 400, headers })
  const gone = () => Response.json({ status: 'expired' }, { status: 410, headers })
  const role = isAdminOwner(r.owner) ? 'admin' : 'user'
  setAuditActor({ sub: r.owner, role, via: 'one-time' })
  // They approved it signed in
  const p: Principal = { sub: r.owner, role, via: 'session' }
  addAuditDetail({ desktop: r.desktop })
  if (r.sandbox) setAuditTarget({ kind: 'sandbox', name: r.sandbox })
  if (r.desktop && r.sandbox) {
    // Opening one more sandbox: the desktop's own token goes on with that one added; the approval alone hands out nothing
    const previous = previous_token ? resolveToken(previous_token) : null
    if (!previous?.creator || previous.owner !== r.owner) return Response.json({ error: "previous_token: the Claude desktop app's own token is needed (run its install line first)" }, { status: 400, headers })
    // Deleted since the approval, and the name may be another sandbox's: the token and the key are not for that one
    const { sandbox, of } = r
    const same = () => !!of && stillTheOne(sandbox, of)
    if (!same()) return gone()
    if (ssh_key !== undefined) {
      const owner = sandboxOwner(r.sandbox)
      const added = owner ? await addSandboxKey(p, r.sandbox, owner, ssh_key) : { error: 'the sandbox has no owner' }
      if ('error' in added) return Response.json({ error: `ssh_key: ${added.error}` }, { status: 400, headers })
      // That took a while
      if (!same()) return gone()
    }
    const { token, info } = createCreatorToken(r.owner, new Date(), [...new Set([...previous.creator, r.sandbox])])
    addAuditDetail({ token_id: info.id })
    // The item's key in claude-code containers goes over to the new token before the old one is revoked
    await moveClaudeCodeKeys(p, previous.id, info.id, previous.creator)
    revokeToken(previous.id)
    return Response.json({ status: 'approved', token, expires_at: info.expires_at, name: info.name, sandbox: r.sandbox }, { headers })
  }
  if (r.desktop) {
    // The desktop app renews: the old creator token of this owner hands its sandboxes on and goes; any other previous_token is ignored
    const previous = previous_token ? resolveToken(previous_token) : null
    const mine = previous?.creator && previous.owner === r.owner ? previous : null
    const { token, info } = createCreatorToken(r.owner, new Date(), mine?.creator ?? [])
    setAuditTarget({ kind: 'token', name: info.id, owner: r.owner })
    if (mine) {
      await moveClaudeCodeKeys(p, mine.id, info.id, mine.creator ?? [])
      revokeToken(mine.id)
    }
    return Response.json({ status: 'approved', token, expires_at: info.expires_at, name: info.name }, { headers })
  }
  if (!r.sandbox || !r.of) return gone()
  return Response.json({ status: 'approved', sandbox: r.sandbox, name: rawNameOf(r.sandbox) ?? r.sandbox, ...projectLinkAnswer(r.sandbox, issueProjectLink(r.sandbox, r.of, Date.now(), { owner: r.owner })) }, { headers })
})
