import { filesRoute } from '../../../../services/filesRoute'
import { executor } from '../../../../services/executor'
import { fileRootsOf, filesMaxUpload } from '../../../../services/sandboxFiles'
import { audited } from '../../../../services/audit/audited'
import { addAuditDetail } from '../../../../services/audit/context'

export const openapi = {
  mcp: { name: 'list_sandbox_files' },
  summary: "List a folder of the sandbox's files (/root, /home, /srv and /opt, the folders kept over a deep sleep, and the apps' volumes: see list_sandbox_volumes)",
  tags: ['files'],
  security: [{ bearerAuth: [] }],
  parameters: [{ name: 'path', in: 'query', description: 'The folder, e.g. /root/app (default: /root)', schema: { type: 'string' } }],
  responses: {
    200: { description: '{ path, roots, max_upload (bytes), entries: [{ name, type: dir | file | link | other, size, mtime }] }, folders first' },
    400: { description: 'Not in one of the four folders or a volume, or not a folder' },
    404: { description: 'Sandbox or folder not found' },
    409: { description: 'The sandbox is not running (reason: not_running)' },
  },
}

export default audited('GET sandboxes/[name]/files', (req: Request): Promise<Response> => filesRoute(req, async c => {
  const path = c.path ?? '/root'
  addAuditDetail({ path })
  return Response.json({ path, roots: fileRootsOf(c.name), max_upload: filesMaxUpload(), entries: await executor().call(c.caller, 'files.list', { name: c.name, path }) })
}))
