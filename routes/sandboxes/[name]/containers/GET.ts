import { filesRoute } from '../../../../services/filesRoute'
import { sandboxContainers } from '../../../../services/sandboxContainers'
import { hasDocker } from '../../../../services/capabilities'
import { noDockerResponse } from '../../../../services/noDocker'
import { audited } from '../../../../services/audit/audited'

export const openapi = {
  mcp: { name: 'list_sandbox_containers' },
  summary: "The containers in the sandbox's own Docker (the apps of its compose projects and any others)",
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: '{ containers: [{ name, project, service, image, state, status }] }; running ones first; more: true when there are more than are listed (1000)' },
    404: { description: 'Sandbox not found' },
    503: { description: 'Its Docker cannot be reached just now: try again' },
    409: { description: 'The sandbox is not running (reason: not_running), or just woken and its Docker not answering yet (reason: docker_starting): try again in a few seconds' },
  },
}

export default audited('GET sandboxes/[name]/containers', (req: Request): Promise<Response> => filesRoute(req, async c => {
  if (!hasDocker(c.name)) return noDockerResponse()
  const { rows, more } = await sandboxContainers(c.caller, c.name)
  return Response.json({ containers: rows, ...(more ? { more } : {}) })
}))
