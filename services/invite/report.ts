import { isAdminOwner } from '../allowlist'
import { auditOn, recordEvent } from '../audit/index'
import { login } from '../login/index'

/**
 * What links gave at p9m-invite goes into the audit log here: p9m-login wrote it down in the same step as the certificate,
 * and forgets it once it is in the log. Twice at worst (this process ended in between), never not at all.
 */
/** At a time: more would not go into one call (login/wire.ts) */
const MOST = 500

export async function reportUses(): Promise<void> {
  const ids: string[] = []
  for (const u of (await login().call('invitations.uses', {})).slice(0, MOST)) {
    const written = await recordEvent({
      action: 'certificate.create', outcome: 'ok', status: 201, channel: 'api', ip: u.address,
      actor: { sub: u.owner, role: isAdminOwner(u.owner) ? 'admin' : 'user', via: 'one-time' },
      target: { kind: 'certificate', name: u.id, owner: u.owner },
      // As the console's own (routes/invite/POST.ts), and when: this may have been down meanwhile
      detail: { name: u.name, ...(u.sandbox ? { sandbox: u.sandbox } : {}), ...(u.program ? { program: true } : {}), expires_at: u.expires_at, invitation: true, used_at: u.at },
    })
    // Null with the log on: it could not be written, so once more later
    if (written || !auditOn()) ids.push(u.id)
  }
  if (ids.length) await login().call('invitations.reported', { ids })
}
