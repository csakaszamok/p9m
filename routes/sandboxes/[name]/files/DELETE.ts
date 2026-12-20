import { filesRoute, requirePath } from '../../../../services/filesRoute'
import { executor } from '../../../../services/executor'
import { audited } from '../../../../services/audit/audited'
import { addAuditDetail } from '../../../../services/audit/context'

export const openapi = {
  mcp: { name: 'delete_sandbox_file' },
  summary: "Delete a file or a folder (with everything in it) of the sandbox's files",
  tags: ['files'],
  security: [{ bearerAuth: [] }],
  parameters: [{ name: 'path', in: 'query', required: true, description: "e.g. /root/old.log; not /root, /home, /srv or /opt themselves, nor a volume's folder", schema: { type: 'string' } }],
  responses: {
    200: { description: '{ deleted: path }' },
    400: { description: "No path, one of the four folders or a volume's own folder, or outside them" },
    404: { description: 'Sandbox not found' },
    409: { description: 'The sandbox is not running (reason: not_running)' },
  },
}

export default audited('DELETE sandboxes/[name]/files', (req: Request): Promise<Response> => filesRoute(req, async c => {
  const path = requirePath(c)
  addAuditDetail({ path })
  await executor().call(c.caller, 'files.remove', { name: c.name, path })
  return Response.json({ deleted: path })
}))
