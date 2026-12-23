import { checkDockerKeys, projectDirFiles, readDockerKeys, stillTheOne, takeProjectLink } from '../../../services/projectLink'
import { prepareExport } from '../../../services/agentExport'
import { LoginDownError } from '../../../services/login/client'
import { login } from '../../../services/login/index'
import { dockerHostName } from '../../../services/dockerAccess'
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
    410: { description: 'The link has expired or was used, or its sandbox is gone' },
  },
}

const text = (t: string, status: number) => new Response(t, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } })
const over = () => text('this link has expired or was used: ask for a new one (project_dir_link)\n', 410)

export default audited('GET project-dir/[token]', async (req: Request): Promise<Response> => {
  const token = new URL(req.url).pathname.split('/')[2] ?? ''
  const link = takeProjectLink(token)
  if (!link) return over()
  const { sandbox: name, of, grant } = link
  setAuditTarget({ kind: 'sandbox', name })
  // Deleted since, and the name is another sandbox's: its keys are not this link's
  if (!stillTheOne(name, of)) return over()
  let files: Array<{ name: string; data: string; mode?: number }>
  try {
    if (grant) {
      // Build (and check the keys) first, the token only then: one nobody receives is never made
      const k = readDockerKeys(name)
      checkDockerKeys(k.ca_cert, k.client_cert, k.client_key)
      const build = prepareExport(name, { docker: true })
      const r = await login().call('grant.use', { code: grant })
      // Everyone was signed out since they agreed, or its time is over
      if (!r.ok) return over()
      // Whom the link's token is for; a link without one does not say who holds it
      setAuditActor({ sub: r.principal.sub, role: r.principal.role, via: 'one-time' })
      addAuditDetail({ token_id: r.info.id })
      files = build(r.token).map(f => ({ name: f.path, data: f.data, mode: f.mode }))
    } else files = projectDirFiles({ name, ...readDockerKeys(name), docker_host: dockerHostName(name) }, userUrl())
  } catch (err) {
    if (err instanceof LoginDownError) throw err
    // Whoever has the link is not signed in: the error may name a path on the server
    console.error(`[project-dir] ${name}: cannot give the sandbox's Docker keys:`, err)
    return text("the sandbox's Docker keys cannot be given: ask the administrator, the reason is in Purgatorium's log\n", 500)
  }
  return new Response(new Uint8Array(tarFiles(files)), { headers: { 'Content-Type': 'application/x-tar', 'Cache-Control': 'no-store' } })
})
