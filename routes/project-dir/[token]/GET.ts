import { checkDockerKeys, projectDirFiles, readDockerKeys, stillTheOne, takeProjectLink } from '../../../services/projectLink'
import { prepareExport } from '../../../services/agentExport'
import { createToken } from '../../../services/tokens'
import { dockerHostName } from '../../../services/dockerAccess'
import { userUrl } from '../../../services/userHost'
import { tarFiles } from '../../../services/tar'
import { isAdminOwner } from '../../../services/allowlist'
import { audited } from '../../../services/audit/audited'
import { addAuditDetail, setAuditActor, setAuditTarget } from '../../../services/audit/context'

export const openapi = {
  // The link itself is the authorization (single use, 5 minutes); project_dir_link makes it
  mcp: false,
  summary: "A project's .p9m folder as a tar, from a single-use link",
  tags: ['sandboxes'],
  responses: {
    200: { description: 'application/x-tar' },
    410: { description: 'The link has expired or was used, or its sandbox is gone' },
  },
}

export default audited('GET project-dir/[token]', async (req: Request): Promise<Response> => {
  const token = new URL(req.url).pathname.split('/')[2] ?? ''
  const link = takeProjectLink(token)
  const over = () => new Response('this link has expired or was used: ask for a new one (project_dir_link)\n', { status: 410, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } })
  if (!link) return over()
  const { sandbox: name, of, withToken } = link
  setAuditTarget({ kind: 'sandbox', name })
  // Whom the link's token is for; a link without one does not say who holds it
  if (withToken) setAuditActor({ sub: withToken.owner, role: isAdminOwner(withToken.owner) ? 'admin' : 'user', via: 'one-time' })
  // Deleted since, and the name may be another sandbox's: its keys are not this link's
  if (!stillTheOne(name, of)) return over()
  let files: Array<{ name: string; data: string; mode?: number }>
  try {
    if (withToken) {
      // Build (and check the keys) first, the token only then: one nobody receives is never made
      const k = readDockerKeys(name)
      checkDockerKeys(k.ca_cert, k.client_cert, k.client_key)
      const build = prepareExport(name, { docker: true })
      const { token: t, info } = createToken(withToken.owner, `Claude Code init ${new Date().toISOString().slice(0, 10)}`, '90d', new Date(), name)
      addAuditDetail({ token_id: info.id })
      files = build(t).map(f => ({ name: f.path, data: f.data, mode: f.mode }))
    } else files = projectDirFiles({ name, ...readDockerKeys(name), docker_host: dockerHostName(name) }, userUrl())
  } catch (err) {
    return new Response(`cannot give the sandbox's Docker keys: ${err instanceof Error ? err.message : err}\n`, { status: 500, headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
  }
  return new Response(new Uint8Array(tarFiles(files)), { headers: { 'Content-Type': 'application/x-tar', 'Cache-Control': 'no-store' } })
})
