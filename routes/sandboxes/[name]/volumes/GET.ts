import { filesRoute } from '../../../../services/filesRoute'
import { sandboxVolumes } from '../../../../services/sandboxVolumes'
import { hasDocker } from '../../../../services/capabilities'
import { noDockerResponse } from '../../../../services/noDocker'
import { audited } from '../../../../services/audit/audited'

export const openapi = {
  mcp: { name: 'list_sandbox_volumes' },
  summary: "The volumes of the apps in the sandbox's own Docker; their files are under each one's path, through the files tools",
  tags: ['files'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: '{ volumes: [{ name, path, project, containers: [{ name, service, running, mount }] }] }; path is e.g. /var/lib/docker/volumes/shop_db/_data' },
    404: { description: 'Sandbox not found' },
    409: { description: 'The sandbox is not running (reason: not_running), or just woken and its Docker not answering yet (reason: docker_starting): try again in a few seconds' },
  },
}

export default audited('GET sandboxes/[name]/volumes', (req: Request): Promise<Response> => filesRoute(req, async c => hasDocker(c.name) ? Response.json({ volumes: await sandboxVolumes(c.caller, c.name) }) : noDockerResponse()))
