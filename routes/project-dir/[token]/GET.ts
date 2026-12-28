import { checkDockerKeys, projectDirFiles, stillTheOne, takeProjectLink } from '../../../services/projectLink'
import { prepareExport } from '../../../services/agentExport'
import { executor } from '../../../services/executor'
import { LoginDownError } from '../../../services/login/client'
import { keepProof } from '../../../services/login/context'
import { login } from '../../../services/login/index'
import { dockerHostName } from '../../../services/dockerAccess'
import { byCertificateOnly, NO_KEYS } from '../../../services/dockerByCertificate'
import { userUrl } from '../../../services/userHost'
import { tarFiles } from '../../../services/tar'
import { audited } from '../../../services/audit/audited'
import { addAuditDetail, setAuditActor, setAuditTarget } from '../../../services/audit/context'

export const openapi = {
  // The link itself is the authorization (single use, 5 minutes); project_dir_link makes it
  mcp: false,
  summary: "A project's .p9m folder as a tar, from a single-use link",
  tags: ['sandboxes'],
  responses: {
    200: { description: 'application/x-tar' },
    409: { description: 'The server lets nobody in without a client certificate, and no Docker keys are given out: Connect a project instead. The link is not used up' },
    410: { description: 'The link has expired or was used, its sandbox is gone, everyone was signed out since, or the token that asked for it was revoked' },
    500: { description: "The sandbox's Docker keys cannot be read or do not belong together: the link is used up" },
    503: { description: 'Purgatorium cannot give them just now: the link is used up' },
  },
}

/** For whoever runs curl: what to do, in words */
const text = (t: string, status: number) => new Response(t, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } })
const over = () => text('this link has expired or was used: ask for a new one (project_dir_link)\n', 410)

export default audited('GET project-dir/[token]', async (req: Request): Promise<Response> => {
  // A link from before the server let nobody in without a certificate
  if (byCertificateOnly()) return text(`${NO_KEYS}\n`, 409)
  const token = new URL(req.url).pathname.split('/')[2] ?? ''
  const link = takeProjectLink(token)
  if (!link) return over()
  const { sandbox: name, of, keys, grant } = link
  setAuditTarget({ kind: 'sandbox', name })
  try {
    // Deleted since, and the name is another sandbox's: its keys are not this link's
    if (!stillTheOne(name, of)) return over()
    const allowed = await login().call('grant.keys', { code: keys })
    // Everyone was signed out since, the token that asked for the link was revoked, or its time is over
    if (!allowed.ok) return over()
    keepProof(allowed.proof, allowed.principal)
    const k = await executor().call(allowed.principal, 'inner.keys', { name })
    try { checkDockerKeys(k.ca_cert, k.client_cert, k.client_key) } catch (err) {
      console.error(`[project-dir] ${name}: its Docker keys cannot be used:`, (err as Error).message)
      return text(`the sandbox's Docker keys cannot be used, ${(err as Error).message}: make new ones in Purgatorium (the sandbox, Access, Rotate Docker keys), then ask for a new link (project_dir_link)\n`, 500)
    }
    let files: Array<{ name: string; data: string; mode?: number }>
    if (grant) {
      // The token only now: one nobody receives is never made
      const build = prepareExport(name, { docker: true, keys: k })
      const r = await login().call('grant.use', { code: grant })
      if (!r.ok) return over()
      // Whom the link's token is for; a link without one does not say who holds it
      setAuditActor({ sub: r.principal.sub, role: r.principal.role, via: 'one-time' })
      addAuditDetail({ token_id: r.info.id })
      files = build(r.token).map(f => ({ name: f.path, data: f.data, mode: f.mode }))
    } else files = projectDirFiles({ name, ...k, docker_host: dockerHostName(name) }, userUrl())
    return new Response(new Uint8Array(tarFiles(files)), { headers: { 'Content-Type': 'application/x-tar', 'Cache-Control': 'no-store' } })
  } catch (err) {
    // What went wrong inside is for the log, not for a machine somewhere
    console.error(`[project-dir] ${name}: its keys could not be given:`, err instanceof Error ? err.message : err)
    const down = err instanceof LoginDownError || (err as { status?: unknown } | null)?.status === 503
    return down ? text('Purgatorium cannot give the Docker keys just now: in a minute, ask for a new link (project_dir_link)\n', 503)
      : text("the sandbox's Docker keys could not be read: ask for a new link (project_dir_link)\n", 500)
  }
})
