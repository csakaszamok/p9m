import { pageSession } from '../../../services/ui/layout'
import { chooseDone, chooseExpired, chooseMessage, chooseNotYours } from '../../../services/ui/desktopChoosePage'
import { fullSandboxName } from '../../../services/ui/activatePage'
import { sameOrigin, type Principal } from '../../../services/principal'
import { approveSession, claimSession, markFailed, markReady, releaseSession, sessionById } from '../../../services/desktopSessions'
import { getOwnedSandbox } from '../../../services/access'
import { createSandboxRequest } from '../../../services/sandboxCreate'
import { addCreatedSandbox, tokenIsLive } from '../../../services/tokens'
import { addClaudeCodeKey } from '../../../services/sandboxKeys'
import { claudeCodeUp, errorTail } from '../../../services/claudeCodeUp'
import { rawNameOf } from '../../../services/naming'
import { hasDocker } from '../../../services/capabilities'
import { NO_DOCKER } from '../../../services/noDocker'
import { audited } from '../../../services/audit/audited'
import { addAuditDetail, setAuditActor, setAuditTarget } from '../../../services/audit/context'

export default audited('POST desktop/choose', async (req: Request): Promise<Response> => {
  const session = pageSession(req)
  if (!session) return new Response(null, { status: 303, headers: { location: '/login' } })
  setAuditActor({ sub: session.sub, role: session.role, via: 'user-session' })
  // A page on another site must not pick a sandbox for the signed-in user
  if (!sameOrigin(req)) return chooseMessage('Cross-site request rejected.', 403, 'error')
  let form: FormData
  try { form = await req.formData() } catch { return chooseMessage('Bad request.', 400, 'error') }
  const id = String(form.get('id') ?? '')
  const s = id ? sessionById(id) : null
  if (!s || s.status === 'expired') return chooseExpired()
  // Only the owner of the token that asked; the admin's click counts for no one else's request
  if (s.owner !== session.sub) return chooseNotYours(session.sub, id)
  if (s.status !== 'pending') return chooseDone(s.status, s.error)
  // The menu item's token revoked or expired since it asked: its poll can never get the answer
  if (!tokenIsLive(s.tokenId)) return chooseExpired()
  const wantNew = form.get('new') === '1'
  addAuditDetail({ new: wantNew })
  const picked = String(form.get('sandbox') ?? '')
  if (!wantNew && !picked) return chooseMessage('Pick a sandbox, or New sandbox.', 400, 'error')

  // A second click while the first one still works finds it taken
  if (!claimSession(id)) return chooseMessage('This session is being started in another tab: wait for that one.', 409)
  let name: string
  let asleep = false
  try {
    if (wantNew) {
      // The same create as POST /sandboxes, as the owner: their limits and the server's room apply
      const p: Principal = { sub: session.sub, role: session.role, via: 'session' }
      const res = await createSandboxRequest(p, {})
      const body = await res.json().catch(() => ({})) as { name?: string; error?: string }
      if (res.status !== 201 || !body.name) {
        const msg = `The sandbox could not be created: ${body.error ?? `error ${res.status}`}`
        markFailed(id, msg)
        return chooseMessage(msg, res.status === 201 ? 500 : res.status, 'error')
      }
      name = fullSandboxName(body.name)
    } else {
      // Checked here, not only on the page: a crafted value for someone else's sandbox is refused. As a user, also for
      // the admin: only their own sandboxes go on their token
      let sandbox
      try { sandbox = await getOwnedSandbox({ sub: session.sub, role: 'user', via: 'session' }, fullSandboxName(picked)) } catch {
        releaseSession(id)
        return chooseMessage('You cannot open a Claude session in this sandbox.', 403, 'error')
      }
      // The session runs in its claude-code container, on the sandbox's Docker
      if (!hasDocker(sandbox.name)) {
        releaseSession(id)
        return chooseMessage(`A Claude session cannot run in this sandbox: ${NO_DOCKER}.`, 409, 'error')
      }
      name = sandbox.name
      asleep = sandbox.status !== 'running'
    }
  } catch (err) {
    releaseSession(id)
    throw err
  }

  // Approved first: a request that expired meanwhile puts nothing on the token's list, no key in the container
  setAuditTarget({ kind: 'sandbox', name })
  if (!approveSession(id, name)) return chooseExpired()
  try {
    addCreatedSandbox(s.tokenId, name)
    const added = await addClaudeCodeKey({ sub: session.sub, role: session.role, via: 'session' }, name, s.tokenId, s.key)
    if ('error' in added) throw new Error(added.error)
  } catch (err) {
    const msg = `The session could not be started: ${errorTail(err, 1)}`
    console.error(`[desktop] ${name}: the app's key did not go in: ${errorTail(err, 1)}`)
    markFailed(id, msg)
    return chooseMessage(msg, 500, 'error')
  }

  // The slow part (waking, the first image pull) in the background: the script's poll learns how it ends
  const raw = rawNameOf(name) ?? name
  claudeCodeUp(name, { wake: !wantNew }).then(() => { markReady(id) }, err => {
    const tail = errorTail(err)
    console.error(`[desktop] claude-code in ${name} did not start: ${tail}`)
    markFailed(id, tail)
  })
  return chooseMessage(asleep ? `Waking ${raw}, then starting the session in it… you can close this tab.` : `Starting the session in ${raw}… you can close this tab.`)
})
