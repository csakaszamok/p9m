import { createSocketInvites, LoginDownError } from '../login/client'
import { INVITES_SOCKET, invitesSocketPath } from '../login/invitesSocket'
import type { InvitesApi } from '../login/invites'
import { INVITE_PORT } from './port'
import { createDoor, type Door } from './server'

/** p9m-login goes by it: without a question for 10 seconds it gives out no link that leads here */
const EVERY_MS = 2_000
/** It may be busy, or starting: only this many questions in a row without an answer end what is open */
const PATIENCE = 3

/** Asks p9m-login again and again whether an invitation is open. No answer for a while: none is, as nothing could be given either */
export function watchInvitations(o: { invites: InvitesApi; door: Door; everyMs?: number }): { stop(): void } {
  let timer: NodeJS.Timeout, over = false, open = false, unanswered = 0
  async function look(): Promise<void> {
    try { open = await o.invites.call('open', {}) === true; unanswered = 0 } catch (err) {
      if (!unanswered++) console.error('[invite] p9m-login does not answer:', err instanceof LoginDownError ? (err.cause as Error | undefined)?.message ?? err.message : err instanceof Error ? err.message : err)
      if (unanswered >= PATIENCE) open = false
    }
    if (over) return
    await o.door.set(open).catch(err => console.error('[invite] cannot listen:', err instanceof Error ? err.message : err))
    timer = setTimeout(look, o.everyMs ?? EVERY_MS)
  }
  void look()
  return { stop: () => { over = true; clearTimeout(timer) } }
}

/** As PID 1: SIGTERM and SIGINT end it */
export function runAsProcess(): void {
  const invites = createSocketInvites({ path: invitesSocketPath() ?? INVITES_SOCKET })
  const watch = watchInvitations({ invites, door: createDoor({ invites, port: INVITE_PORT }) })
  console.log('[invite] ready')
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => { watch.stop(); process.exit(0) })
}
