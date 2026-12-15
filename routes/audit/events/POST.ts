import { requirePrincipal } from '../../../services/principal'
import { clientIp } from '../../../services/clientIp'
import { recordEvent } from '../../../services/audit/index'
import { auditContext } from '../../../services/audit/context'
import { sandboxOwner } from '../../../services/audit/owner'
import type { Detail, EventInput, Outcome, Target } from '../../../services/audit/event'
import { audited } from '../../../services/audit/audited'

export const openapi = {
  // For the scripts beside the server (restore-backups, clone-sandbox), not for an agent
  mcp: false,
  summary: 'An audit event from a script of the admin\'s (ADMIN_TOKEN only): one of the actions scripts report',
  tags: ['audit'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: '{ seq } of the event written' },
    400: { description: 'Not an event a script reports' },
    401: { description: 'Unauthorized' },
    403: { description: 'Only ADMIN_TOKEN' },
    503: { description: 'Not recorded: the audit log is off or cannot be written' },
  },
}

/** What the scripts report: a restore of a lost server (restore-backups.mjs) and copies of a sandbox (clone-sandbox.mjs) */
export const SCRIPT_ACTIONS = ['server.restore.started', 'server.restore.finished', 'backup.restore', 'sandbox.copy.pack', 'sandbox.copy.unpack']
const OUTCOMES: Outcome[] = ['ok', 'denied', 'failed']
const MAX_BODY = 16 * 1024
const MAX_NAME = 200
const MAX_KEYS = 10
const MAX_LENGTH = 512

const bad = (error: string) => Response.json({ error }, { status: 400 })
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
const shortString = (v: unknown, required: boolean) => v === undefined ? !required : typeof v === 'string' && v.length > 0 && v.length <= MAX_NAME

function targetOf(v: unknown): Target | string {
  if (!isObject(v) || Object.keys(v).some(k => k !== 'kind' && k !== 'name' && k !== 'owner')) return 'target: { kind, name, owner? }'
  if (!shortString(v.kind, true) || !shortString(v.name, true) || !shortString(v.owner, false)) return `target: strings of up to ${MAX_NAME} characters`
  const t: Target = { kind: v.kind as string, name: v.name as string }
  // As the wrapper does for a sandbox: its owner now, when the script did not say
  const owner = (v.owner as string | undefined) ?? (t.kind === 'sandbox' ? sandboxOwner(t.name) : undefined)
  return owner ? { ...t, owner } : t
}

function detailOf(v: unknown): Detail | string {
  if (!isObject(v)) return 'detail: an object'
  const entries = Object.entries(v)
  if (entries.length > MAX_KEYS) return `detail: at most ${MAX_KEYS} keys`
  const out: Detail = {}
  for (const [k, value] of entries) {
    if (!/^[a-z][a-z0-9_]{0,39}$/.test(k)) return `detail: ${k.slice(0, 40)} is not a key`
    if (typeof value === 'string') out[k] = value.length > MAX_LENGTH ? value.slice(0, MAX_LENGTH) + '…' : value
    else if ((typeof value === 'number' && Number.isFinite(value)) || typeof value === 'boolean') out[k] = value
    else return `detail: ${k} is not a string, number or boolean`
  }
  return out
}

export default audited('POST audit/events', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  if (p.via !== 'admin-token') return Response.json({ error: 'Only ADMIN_TOKEN' }, { status: 403 })

  const text = await req.text().catch(() => '')
  if (text.length > MAX_BODY) return bad('too long')
  let body: unknown
  try { body = JSON.parse(text) } catch { return bad('not JSON') }
  if (!isObject(body)) return bad('{ action, outcome, target?, detail? }')
  const extra = Object.keys(body).find(k => !['action', 'outcome', 'target', 'detail'].includes(k))
  if (extra) return bad(`${extra.slice(0, 40)}: not a field of an event`)
  if (typeof body.action !== 'string' || !SCRIPT_ACTIONS.includes(body.action)) return bad(`action: one of ${SCRIPT_ACTIONS.join(', ')}`)
  if (!OUTCOMES.includes(body.outcome as Outcome)) return bad('outcome: ok, denied or failed')

  const event: EventInput = {
    action: body.action, outcome: body.outcome as Outcome, channel: 'script',
    actor: { sub: 'admin', role: 'admin', via: 'admin-token' },
  }
  if (body.target !== undefined) {
    const t = targetOf(body.target)
    if (typeof t === 'string') return bad(t)
    event.target = t
  }
  if (body.detail !== undefined) {
    const d = detailOf(body.detail)
    if (typeof d === 'string') return bad(d)
    if (Object.keys(d).length) event.detail = d
  }
  const ip = auditContext()?.ip ?? clientIp(req)
  if (ip) event.ip = ip.slice(0, MAX_LENGTH)
  const written = await recordEvent(event)
  if (!written) return Response.json({ error: 'not recorded: the audit log is off or cannot be written' }, { status: 503 })
  return Response.json({ seq: written.seq })
})
