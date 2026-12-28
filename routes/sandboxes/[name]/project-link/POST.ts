import { requirePrincipal } from '../../../../services/principal'
import { asCaller, throwSignIn } from '../../../../services/login/asCaller'
import { login } from '../../../../services/login/index'
import { executor } from '../../../../services/executor'
import { getOwnedSandbox } from '../../../../services/access'
import { hasDocker } from '../../../../services/capabilities'
import { noDockerResponse } from '../../../../services/noDocker'
import { dockerAccessState } from '../../../../services/dockerAccess'
import { noKeysResponse } from '../../../../services/dockerByCertificate'
import { checkDockerKeys, issueProjectLink, projectLinkAnswer, sandboxOfOwner } from '../../../../services/projectLink'
import { audited } from '../../../../services/audit/audited'

export const openapi = {
  mcp: { name: 'project_dir_link' },
  summary: "A single-use link to the project's .p9m folder, with the sandbox's Docker keys",
  description: "Answers a link that works once, for 5 minutes, and the command that unpacks it into the project (`curl -sf \"<url>\" | tar -x -C \"<project folder>\"`): the .p9m folder with .gitignore, p9m.env and docker/{ca,cert,key}.pem, the keys checked first. Run the command yourself; never copy a key. Then the docker context commands (a context keeps its own copies of the files: remove it and create it again after new keys or any TLS error, with a new link). An expired or used link answers 410: ask for a new one.",
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: '{ url, expires_in, command, context_commands }' },
    401: { description: 'Unauthorized' },
    404: { description: 'Sandbox not found' },
    409: { description: 'Docker access not enabled yet, or nobody gets in without a client certificate: that opens its Docker, and no keys are given out' },
    500: { description: 'The keys cannot be read or do not belong together' },
    503: { description: 'Too many links wait to be used' },
  },
}

export default audited('POST sandboxes/[name]/project-link', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  const name = new URL(req.url).pathname.split('/')[2]
  const notFound = () => Response.json({ error: `Sandbox not found: ${name}` }, { status: 404 })
  let owner: string
  try { owner = (await getOwnedSandbox(p, name)).owner } catch (err) { throwSignIn(err); return notFound() }
  if (!hasDocker(name)) return noDockerResponse()
  const none = noKeysResponse()
  if (none) return none
  if (dockerAccessState(name) !== 'ready') return Response.json({ error: 'enable Docker access first (the sandbox → Access → Enable; it restarts the sandbox)' }, { status: 409 })
  const of = sandboxOfOwner(name, owner)
  if (!of) return notFound()
  // Only to see that the link will be worth something: the keys that go out are read when it is opened
  try {
    const k = await executor().call(p, 'inner.keys', { name })
    checkDockerKeys(k.ca_cert, k.client_cert, k.client_key)
  } catch (err) {
    throwSignIn(err)
    return Response.json({ error: `the sandbox's Docker keys: ${err instanceof Error ? err.message : err}` }, { status: 500 })
  }
  const made = await asCaller(p, proof => login().call('grant.make', { proof, for: { kind: 'keys', sandbox: name }, ...(owner !== p.sub ? { owner } : {}) }))
  if (made instanceof Response) return made
  if (!made) return Response.json({ error: 'too many links wait to be used: use one of them, or try again in 15 minutes' }, { status: 503 })
  return Response.json(projectLinkAnswer(name, issueProjectLink(name, of, made.code)), { headers: { 'Cache-Control': 'no-store' } })
})
