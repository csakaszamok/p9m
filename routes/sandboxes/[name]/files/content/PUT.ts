import { filesRoute, requirePath } from '../../../../../services/filesRoute'
import { executor } from '../../../../../services/executor'
import { filesMaxUpload } from '../../../../../services/sandboxFiles'
import { formatBytes } from '../../../../../services/resources'
import { audited } from '../../../../../services/audit/audited'
import { addAuditDetail } from '../../../../../services/audit/context'

export const openapi = {
  mcp: { name: 'write_sandbox_file' },
  summary: "Upload a file into the sandbox's files (replaces one of the same name); missing folders on its path are made",
  tags: ['files'],
  security: [{ bearerAuth: [] }],
  parameters: [{ name: 'path', in: 'query', required: true, description: 'The file to write, e.g. /root/app/config.json', schema: { type: 'string' } }],
  requestBody: { required: true, description: "The file's content", content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } },
  responses: {
    201: { description: '{ path, size }' },
    400: { description: 'No path, or outside /root, /home, /srv and /opt' },
    404: { description: 'Sandbox not found, or a volume that is not there' },
    409: { description: 'The sandbox is not running (reason: not_running)' },
    413: { description: 'Larger than FILES_MAX_UPLOAD' },
  },
}

export default audited('PUT sandboxes/[name]/files/content', (req: Request): Promise<Response> => filesRoute(req, async c => {
  const p = requirePath(c)
  const max = filesMaxUpload()
  const data = Buffer.from(await req.arrayBuffer())
  addAuditDetail({ path: p, size: data.length })
  if (data.length > max) return Response.json({ error: `The file is larger than ${formatBytes(max)} (FILES_MAX_UPLOAD)` }, { status: 413 })
  await executor().upload(c.caller, c.name, p, data)
  return Response.json({ path: p, size: data.length }, { status: 201 })
}))
