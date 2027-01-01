import { executor } from '../../services/executor'
import { pageSession } from '../../services/ui/layout'
import { confirmPage, expiredPage, fullSandboxName, messagePage, statusPage } from '../../services/ui/activatePage'
import { sameOrigin, type Principal } from '../../services/principal'
import { approveDevice, claimDevice, denyDevice, deviceByUserCode, releaseDevice } from '../../services/deviceAuth'
import { signedOut, stillSignedIn, toSignIn, throwSignIn } from '../../services/login/asCaller'
import { proofFor } from '../../services/login/context'
import { login } from '../../services/login/index'
import type { GrantFor } from '../../services/login/ops'
import { getOwnedSandbox } from '../../services/access'
import { dockerAccessState } from '../../services/dockerAccess'
import { sandboxOfOwner } from '../../services/projectLink'
import { sandboxService } from '../../services/sandbox'
import { createSandboxRequest } from '../../services/sandboxCreate'
import { hasDocker } from '../../services/capabilities'
import { NO_DOCKER } from '../../services/noDocker'
import { audited } from '../../services/audit/audited'
import { addAuditDetail, setAuditActor, setAuditTarget } from '../../services/audit/context'

export default audited('POST activate', async (req: Request): Promise<Response> => {
  const session = pageSession(req)
  if (!session) return toSignIn()
  setAuditActor({ sub: session.sub, role: session.role, via: 'user-session' })
  // A page on another site must not approve a code for the signed-in user
  if (!sameOrigin(req)) return messagePage('Cross-site request rejected.', 403, 'error')
  let form: FormData
  try { form = await req.formData() } catch { return messagePage('Bad request.', 400, 'error') }
  const code = String(form.get('code') ?? '')
  const device = code ? deviceByUserCode(code) : null
  if (!device) return expiredPage()
  if (device.status !== 'pending') return statusPage(device.status, 409)
  addAuditDetail({ decision: form.get('decision'), desktop: device.desktop })

  if (form.get('decision') === 'deny') return denyDevice(code) ? messagePage('Denied.') : expiredPage()
  if (form.get('decision') !== 'approve') return messagePage('Bad request.', 400, 'error')

  const p: Principal = { sub: session.sub, role: session.role, via: 'session' }
  // The form may have taken long: nothing is made for someone signed out meanwhile
  if (!await stillSignedIn(p)) return toSignIn()
  // A second click while the first one still works finds it taken
  if (!claimDevice(code)) return statusPage('working', 409)
  // Created here before something else failed: kept with the code, so that the next Approve does not make another
  let created: string | undefined
  const release = () => releaseDevice(code, Date.now(), created)
  // owner: whose token it gives, not always whose sandbox it is (an admin's desktop)
  let approval: { sandbox: string | null; owner: string }
  let sandboxOwner = session.sub
  let made: { code: string } | null, keys: { code: string } | null = null
  try {
    if (device.desktop && device.sandbox) {
      // A sandbox of the user's (the admin's: any) for the desktop's token; its key goes in when the token is handed out
      let sandbox
      try { sandbox = await getOwnedSandbox(p, fullSandboxName(device.sandbox)) } catch (err) {
        throwSignIn(err)
        release()
        return messagePage('You cannot give the Claude desktop app access to this sandbox.', 403, 'error')
      }
      approval = { sandbox: sandbox.name, owner: session.sub }
      sandboxOwner = sandbox.owner
    } else if (device.desktop) {
      // Only a creator token: nothing is created and no sandbox is touched here
      approval = { sandbox: null, owner: session.sub }
    } else if (device.sandbox) {
      // Checked again here, not only on the page: this is what hands out a token
      let sandbox
      try { sandbox = await getOwnedSandbox(p, fullSandboxName(device.sandbox)) } catch (err) {
        throwSignIn(err)
        release()
        return messagePage('You cannot give Claude Code access to this sandbox.', 403, 'error')
      }
      const failed = await withDockerAccess(p, sandbox.name, sandbox.status)
      if (failed) { release(); return failed }
      // Only for people to read: the project is tied without it too
      if (device.title) await executor().call(p, 'sandbox.setTitle', { name: sandbox.name, title: device.title, onlyIfNone: true })
        .catch(err => console.warn(`[title] ${sandbox.name}: could not be written: ${err instanceof Error ? err.message : err}`))
      // The token is the owner's, also when the admin approves a user's sandbox
      approval = { sandbox: sandbox.name, owner: sandbox.owner }
      sandboxOwner = sandbox.owner
    } else {
      // The same create as POST /sandboxes: the user's limits and the server's room apply
      const res = await createSandboxRequest(p, { ...(device.template ? { template: device.template } : {}), ...(device.title ? { title: device.title } : {}) })
      const body = await res.json().catch(() => ({})) as { name?: string; error?: string }
      if (res.status !== 201 || !body.name) {
        release()
        return messagePage(`The sandbox could not be created: ${body.error ?? `error ${res.status}`}`, res.status === 201 ? 500 : res.status, 'error')
      }
      const name = created = fullSandboxName(body.name)
      addAuditDetail({ new: true })
      const failed = await withDockerAccess(p, name, 'running')
      if (failed) { release(); return failed }
      approval = { sandbox: name, owner: session.sub }
    }
    // What the program gets later, a token and the Docker keys, agreed to now, with the approver's own proof
    const what: GrantFor = device.desktop ? { kind: 'creator', sandbox: approval.sandbox } : { kind: 'sandbox', sandbox: approval.sandbox! }
    const agreed = async (to: GrantFor) => login().call('grant.make', { proof: await proofFor(p), for: to, ...(approval.owner !== session.sub ? { owner: approval.owner } : {}) })
    made = await agreed(what)
    if (made && !device.desktop) keys = await agreed({ kind: 'keys', sandbox: approval.sandbox! })
  } catch (err) {
    release()
    if (signedOut(err)) return toSignIn()
    throw err
  }
  if (approval.sandbox) setAuditTarget({ kind: 'sandbox', name: approval.sandbox })
  if (!made || (!device.desktop && !keys)) {
    release()
    return messagePage('Too many approvals wait to be used: try again in 15 minutes.', 503, 'error')
  }
  const confirm = approveDevice(code, { ...approval, of: approval.sandbox ? sandboxOfOwner(approval.sandbox, sandboxOwner) : null, grant: made.code, ...(keys ? { keys: keys.code } : {}) })
  return confirm ? confirmPage(confirm) : expiredPage()
})

/** Docker access on (new certificates) unless it is; the error page when it fails */
async function withDockerAccess(p: Principal, name: string, status: string): Promise<Response | null> {
  if (!hasDocker(name)) return messagePage(`Claude Code cannot use this sandbox: ${NO_DOCKER}.`, 409, 'error')
  if (dockerAccessState(name) === 'ready') return null
  try {
    // A sandbox in deep sleep has no containers to restart: the new certificates load when it wakes
    await sandboxService.rotateDockerKeys(p, name, status !== 'deep_sleep')
    return null
  } catch (err) {
    throwSignIn(err)
    const msg = err instanceof Error ? err.message : String(err)
    if (['HELD', 'LOCKED'].includes(String((err as { code?: string }).code))) return messagePage(`Docker access could not be enabled now: ${msg}.`, 409, 'error')
    return messagePage(`Docker access could not be enabled (${msg}): restart the sandbox, then approve again.`, 500, 'error')
  }
}
