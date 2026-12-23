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
    200: { description: '{ containers: [{ name, project, service, image, state, status }] }; running ones first' },
    404: { description: 'Sandbox not found' },
    409: { description: 'The sandbox is not running (reason: not_running), or just woken and its Docker not answering yet (reason: docker_starting): try again in a few seconds' },
  },
}

export default audited('GET sandboxes/[name]/containers', (req: Request): Promise<Response> => filesRoute(req, async c => hasDocker(c.name) ? Response.json({ containers: await sandboxContainers(c.caller, c.name) }) : noDockerResponse()))
