import { pageSession } from '../../services/ui/layout'
import { confirmPage, expiredPage, fullSandboxName, messagePage, statusPage } from '../../services/ui/activatePage'
import { sameOrigin, type Principal } from '../../services/principal'
import { approveDevice, claimDevice, denyDevice, deviceByUserCode, releaseDevice } from '../../services/deviceAuth'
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
  if (!session) return new Response(null, { status: 303, headers: { location: '/login' } })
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

  // A second click while the first one still works finds it taken
  if (!claimDevice(code)) return statusPage('working', 409)
  const p: Principal = { sub: session.sub, role: session.role, via: 'session' }
  // owner: whose token it gives, not always whose sandbox it is (an admin's desktop)
  let grant: { sandbox: string | null; owner: string }
  let listed = { owner: session.sub, status: 'running' }
  try {
    if (device.desktop && device.sandbox) {
      // A sandbox of the user's (the admin's: any) for the desktop's token; its key goes in when the token is handed out
      let sandbox
      try { sandbox = await getOwnedSandbox(p, fullSandboxName(device.sandbox)) } catch {
        releaseDevice(code)
        return messagePage('You cannot give the Claude desktop app access to this sandbox.', 403, 'error')
      }
      grant = { sandbox: sandbox.name, owner: session.sub }
      listed = sandbox
    } else if (device.desktop) {
      // Only a creator token: nothing is created and no sandbox is touched here
      grant = { sandbox: null, owner: session.sub }
    } else if (device.sandbox) {
      // Checked again here, not only on the page: this is what hands out a token
      let sandbox
      try { sandbox = await getOwnedSandbox(p, fullSandboxName(device.sandbox)) } catch {
        releaseDevice(code)
        return messagePage('You cannot give Claude Code access to this sandbox.', 403, 'error')
      }
      const failed = await withDockerAccess(p, sandbox.name, sandbox.status)
      if (failed) { releaseDevice(code); return failed }
      // The token is the owner's, also when the admin approves a user's sandbox
      grant = { sandbox: sandbox.name, owner: sandbox.owner }
      listed = sandbox
    } else {
      // The same create as POST /sandboxes: the user's limits and the server's room apply
      const res = await createSandboxRequest(p, device.template ? { template: device.template } : {})
      const body = await res.json().catch(() => ({})) as { name?: string; error?: string }
      if (res.status !== 201 || !body.name) {
        releaseDevice(code)
        return messagePage(`The sandbox could not be created: ${body.error ?? `error ${res.status}`}`, res.status === 201 ? 500 : res.status, 'error')
      }
      const name = fullSandboxName(body.name)
      addAuditDetail({ new: true })
      const failed = await withDockerAccess(p, name, 'running')
      if (failed) { releaseDevice(code); return failed }
      grant = { sandbox: name, owner: session.sub }
    }
  } catch (err) {
    releaseDevice(code)
    throw err
  }
  if (grant.sandbox) setAuditTarget({ kind: 'sandbox', name: grant.sandbox })
  const confirm = approveDevice(code, { ...grant, of: grant.sandbox ? sandboxOfOwner(grant.sandbox, listed.owner, listed.status) : null })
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
    const msg = err instanceof Error ? err.message : String(err)
    if (['HELD', 'LOCKED'].includes(String((err as { code?: string }).code))) return messagePage(`Docker access could not be enabled now: ${msg}.`, 409, 'error')
    return messagePage(`Docker access could not be enabled (${msg}): restart the sandbox, then approve again.`, 500, 'error')
  }
}
