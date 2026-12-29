import { requirePrincipal } from '../../../../services/principal'
import { throwSignIn } from '../../../../services/login/asCaller'
import { getOwnedSandbox } from '../../../../services/access'
import { reposOf, versionsOf } from '../../../../services/registryScans'
import { publicPullOn } from '../../../../services/registryAccess'
import { executor } from '../../../../services/executor'
import { rawNameOf } from '../../../../services/naming'
import { audited } from '../../../../services/audit/audited'

export const openapi = {
  mcp: { name: 'list_sandbox_images' },
  summary: "The sandbox's images in the p9m registry, with secret-scan results, and how much of its limit they take",
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  responses: { 200: { description: '{ registry, public_pull, usage: { used, loose, limit, full }, repos: [{ repo, versions }] }. usage, in bytes: what is in its images (used), what is in none, deleted or replaced and there until the weekly cleaning, or being uploaded (loose), the most it may have (limit; null: no limit), and what stops a push now (full: images or loose, else null); null when it could not be counted' }, 401: { description: 'Unauthorized' }, 404: { description: 'Sandbox not found' } },
}

export default audited('GET sandboxes/[name]/registry', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  const name = new URL(req.url).pathname.split('/')[2]
  try { await getOwnedSandbox(p, name) } catch (err) { throwSignIn(err); return Response.json({ error: `Sandbox not found: ${name}` }, { status: 404 }) }
  const raw = rawNameOf(name) ?? name
  // The images are shown without it
  const usage = await executor().call(p, 'registry.usage', { name }).catch((err: unknown) => {
    throwSignIn(err)
    console.warn(`[registry] ${name}: what it takes up could not be counted:`, err instanceof Error ? err.message : err)
    return null
  })
  return Response.json({
    registry: `registry.${process.env.HOST_DOMAIN ?? 'lvh.me'}`,
    public_pull: publicPullOn(),
    usage,
    repos: reposOf(raw).map(repo => ({ repo, versions: versionsOf(repo) })),
  })
})
