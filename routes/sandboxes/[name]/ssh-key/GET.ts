import { requirePrincipal } from '../../../../services/principal'
import { throwSignIn } from '../../../../services/login/asCaller'
import { getOwnedSandbox } from '../../../../services/access'
import { executor } from '../../../../services/executor'
import { rawNameOf } from '../../../../services/naming'
import { audited } from '../../../../services/audit/audited'

export const openapi = { mcp: { name: 'get_sandbox_ssh_key' }, summary: "The sandbox's generated SSH private key (for ssh -i)", tags: ['sandboxes'], security: [{ bearerAuth: [] }] }

export default audited('GET sandboxes/[name]/ssh-key', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  const name = new URL(req.url).pathname.split('/')[2]
  const notFound = () => Response.json({ error: `Sandbox not found: ${name}` }, { status: 404 })
  try { await getOwnedSandbox(p, name) } catch (err) { throwSignIn(err); return notFound() }
  let key: string | undefined
  try { key = (await executor().call(p, 'sandbox.generatedKey', { name }))?.privateKey } catch (err) {
    throwSignIn(err)
    // Deleted since: the executor looks for itself
    if (err instanceof Error && err.message.startsWith('Sandbox not found: ')) return notFound()
    throw err
  }
  if (!key) return Response.json({ error: 'No generated SSH key' }, { status: 404 })
  return new Response(key, { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Disposition': `attachment; filename="${rawNameOf(name) ?? name}.key"`, 'Cache-Control': 'no-store' } })
})
