import { markPushed, enqueueScan } from '../../../services/registryScans'
import { isNotifySecret } from '../../../services/notifySecret'
import { audited } from '../../../services/audit/audited'
import { recordEvent } from '../../../services/audit/index'
import { auditContext } from '../../../services/audit/context'
import { SYSTEM } from '../../../services/audit/event'

/** The registry's push notifications (registry/config.yml): every pushed version is scanned for secrets. */
export default audited('POST registry/notify', async (req: Request): Promise<Response> => {
  const auth = req.headers.get('authorization') ?? ''
  if (!auth.startsWith('Bearer ') || !isNotifySecret(auth.slice(7))) return new Response('unauthorized', { status: 401 })
  const body = await req.json().catch(() => ({})) as { events?: Array<{ action?: string; target?: { repository?: string; digest?: string; tag?: string }; actor?: { name?: unknown } }> }
  for (const e of body.events ?? []) {
    const t = e.target
    if (e.action !== 'push' || !t?.repository || !t.digest) continue
    // Untagged pushes too: a version pushed by digest can be pulled by digest
    if (markPushed(t.repository, t.digest, t.tag || undefined)) void enqueueScan(t.repository, t.digest)
    pushed(t.repository, t.digest, e.actor?.name)
  }
  return new Response('ok')
})

/** The audit log: one registry.push, by whom the registry names (its token's subject), else Purgatorium's. Never awaited. */
function pushed(repository: string, digest: string, name: unknown): void {
  try {
    const named = typeof name === 'string' && name ? name.slice(0, 100) : null
    void recordEvent({
      action: 'registry.push', outcome: 'ok',
      channel: named ? auditContext()?.channel ?? 'api' : 'system',
      actor: named ? { sub: named } : SYSTEM,
      detail: { repository: String(repository).slice(0, 512), digest: String(digest).slice(0, 512) },
    })
  } catch { /* never mind */ }
}
