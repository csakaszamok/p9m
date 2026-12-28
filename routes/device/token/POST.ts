import { lookDevice, redeemDevice } from '../../../services/deviceAuth'
import { noKeysResponse } from '../../../services/dockerByCertificate'
import { issueProjectLink, projectLinkAnswer, stillTheOne } from '../../../services/projectLink'
import { keepProof, proveAlso } from '../../../services/login/context'
import { login } from '../../../services/login/index'
import { CREATOR_MAX } from '../../../services/login/seal'
import { rawNameOf } from '../../../services/naming'
import type { Principal } from '../../../services/principal'
import { addSandboxKey, moveClaudeCodeKeys } from '../../../services/sandboxKeys'
import { sandboxOwner } from '../../../services/sandboxSsh'
import { MAX_SSH_KEY, parsePublicKey } from '../../../services/sshKeyFormat'
import { isAdminOwner } from '../../../services/allowlist'
import { audited } from '../../../services/audit/audited'
import { addAuditDetail, setAuditActor, setAuditTarget } from '../../../services/audit/context'

export const openapi = {
  // No auth: the device code and the confirmation code (both in the body, never a URL) are the secret
  mcp: false,
  summary: 'Hand in the confirmation code the user got on the approval page: a single-use link to the .p9m folder',
  tags: ['device'],
  responses: {
    200: { description: '{ status: approved, sandbox, name, url, expires_in, command, context_commands }, once; name: the sandbox as the user knows it (in its addresses, in /p9m:init). For a desktop request: { status: approved, token, expires_at, name }, once: a creator token. previous_token (optional): the desktop\'s old creator token, which the new one replaces, keeping its sandboxes. A desktop request for a sandbox (to open it): previous_token is required, the new token reaches that sandbox too, ssh_key (optional, the desktop\'s public key) gets into it, and the answer adds sandbox (its full name), and ssh_key_error when the key could not be added: the token works all the same (without sandbox: it was deleted while the token was made)' },
    400: { description: 'device_code or code missing, previous_token or ssh_key not a string, ssh_key not a public key or over 8192 bytes, a desktop request for a sandbox without the desktop\'s own previous_token (none of these uses the approval up: ask again with the same codes), or { status: wrong, tries_left }: not the code (5 wrong ones end the request)' },
    403: { description: '{ status: denied }' },
    409: { description: '{ status: pending }: not approved yet; { error }: previous_token\'s list of sandboxes is full, or the server lets nobody in without a client certificate since: no keys are given out, not for a desktop request' },
    410: { description: '{ status: expired }: unknown, expired, used, too many wrong codes, everyone was signed out since the approval, or the sandbox was deleted since (also when there is a new one of its name)' },
  },
}

const headers = { 'Cache-Control': 'no-store' }

const reason = (err: unknown) => err instanceof Error ? err.message : String(err)

/** The desktop's key into the sandbox it opens; why not, or null. The token is made by then, so this fails nothing */
async function addKey(p: Principal, sandbox: string, key: string): Promise<string | null> {
  try {
    const owner = sandboxOwner(sandbox)
    const added = owner ? await addSandboxKey(p, sandbox, owner, key) : { error: 'the sandbox has no owner' }
    return 'error' in added ? added.error : null
  } catch (err) {
    console.error(`[device] ${sandbox}: the desktop app's key did not go in:`, reason(err))
    // The reason is for the log: it may name what is not the caller's to know
    return 'could not be added now'
  }
}

export default audited('POST device/token', async (req: Request): Promise<Response> => {
  let body: unknown
  try { body = await req.json() } catch { body = null }
  const { device_code, code, previous_token, ssh_key } = (body ?? {}) as { device_code?: unknown; code?: unknown; previous_token?: unknown; ssh_key?: unknown }
  if (typeof device_code !== 'string' || !device_code) return Response.json({ error: 'device_code is required' }, { status: 400, headers })
  if (typeof code !== 'string' || !code.trim()) return Response.json({ error: 'code is required: the confirmation code the approval page showed' }, { status: 400, headers })
  if (previous_token !== undefined && typeof previous_token !== 'string') return Response.json({ error: 'previous_token must be a string' }, { status: 400, headers })
  if (ssh_key !== undefined && typeof ssh_key !== 'string') return Response.json({ error: 'ssh_key must be a string' }, { status: 400, headers })
  if (typeof ssh_key === 'string' && Buffer.byteLength(ssh_key) > MAX_SSH_KEY) return Response.json({ error: `ssh_key: longer than ${MAX_SSH_KEY} bytes` }, { status: 400, headers })
  // Before the approval is used up: with a key of a wrong shape it still counts
  const key = ssh_key === undefined ? null : parsePublicKey(ssh_key)
  if (key && 'error' in key) return Response.json({ error: `ssh_key: ${key.error}` }, { status: 400, headers })
  const r = lookDevice(device_code, code)
  if (r.status === 'expired') return Response.json(r, { status: 410, headers })
  if (r.status === 'denied') return Response.json(r, { status: 403, headers })
  if (r.status === 'pending') return Response.json(r, { status: 409, headers })
  if (r.status === 'wrong') return Response.json(r, { status: 400, headers })
  const { sandbox, owner, of, grant, keys } = r
  setAuditActor({ sub: owner, role: isAdminOwner(owner) ? 'admin' : 'user', via: 'one-time' })
  addAuditDetail({ desktop: r.desktop })
  if (sandbox) setAuditTarget({ kind: 'sandbox', name: sandbox })
  const gone = () => Response.json({ status: 'expired' }, { status: 410, headers })
  if (!r.desktop) {
    const none = noKeysResponse()
    if (none) return none
    redeemDevice(device_code, code)
    if (!sandbox || !of || !keys) return gone()
    return Response.json({ status: 'approved', sandbox, name: rawNameOf(sandbox) ?? sandbox, ...projectLinkAnswer(sandbox, issueProjectLink(sandbox, of, keys, Date.now(), grant)) }, { headers })
  }

  // bare: the approval came from a browser, with its certificate where the server asks for one.
  // The desktop's own token, which the new one takes the place of; any other previous_token is ignored
  const before = previous_token?.trim() ?? ''
  const previous = before ? (await proveAlso({ authorization: `Bearer ${before}`, bare: true }))?.principal : undefined
  const mine = previous?.creator && previous.sub === owner ? previous.creator : null
  if (sandbox) {
    // Opening one more sandbox: the desktop's own token goes on with that one added; the approval alone hands out nothing
    if (!mine) return Response.json({ error: "previous_token: the Claude desktop app's own token is needed (run its install line first)" }, { status: 400, headers })
    if (mine.length >= CREATOR_MAX && !mine.includes(sandbox)) return Response.json({ error: `previous_token already reaches ${CREATOR_MAX} sandboxes: delete one first` }, { status: 409, headers })
  }
  // Deleted since the approval, and the name may be another sandbox's: the token and the key are not for that one
  const same = () => !!sandbox && !!of && stillTheOne(sandbox, of)
  if (sandbox && !same()) return gone()
  // Asked twice at once: the other one has it
  if (redeemDevice(device_code, code).status !== 'approved') return gone()
  const got = await login().call('grant.use', { code: grant, ...(mine ? { replaces: before } : {}) })
  // Everyone was signed out since the approval, or its time is over
  if (!got.ok) return gone()
  const { token, info, principal } = got
  keepProof(got.proof, principal, { authorization: `Bearer ${token}`, bare: true })
  if (sandbox) addAuditDetail({ token_id: info.id })
  else setAuditTarget({ kind: 'token', name: info.id, owner })
  // The item's key in claude-code containers goes over to the new token
  if (got.replaced) await moveClaudeCodeKeys(principal, got.replaced.id, info.id, got.replaced.sandboxes)
  // That took a while: deleted meanwhile, no key goes to a later one of the name. The old token is gone by now, so the new
  // one is given all the same, and the answer leaves that sandbox out. A removal also takes it off the tokens' lists, as
  // soon as the web hears of it
  let failed = sandbox && ssh_key !== undefined && same() ? await addKey(principal, sandbox, ssh_key) : null
  const there = same()
  if (sandbox && !there) failed = 'the sandbox was deleted since'
  return Response.json({ status: 'approved', token, expires_at: info.expires_at, name: info.name, ...(there ? { sandbox } : {}), ...(failed ? { ssh_key_error: failed } : {}) }, { headers })
})
