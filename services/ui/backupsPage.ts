// The page where the owners of sandboxes manage their backups (GET and POST /backups)
import type { Session } from '../session'
import { cookieHeader, getCookie, signValue, verifyValue } from '../session'
import { deletedFor, sandboxesFor, type Actor } from '../backup/access'
import { signNext } from '../appAccess/sign'
import { NEXT_COOKIE } from '../appAccess/start'
import { hideRepository, type BackupConfig } from '../backup/config'
import { beingMade, restoreFailed, underWay } from '../backup/requests'
import { jobOf } from '../backup/run'
import { DAYS, describe, simple, type Schedule } from '../backup/schedule'
import { askedOf } from '../backup/scheduler'
import { backupState, type BackupEntry, type BackupState, type DeletedSandbox, type RestoreResult } from '../backup/state'
import { holdOf } from '../hold'
import { mountsOf } from '../hostMounts'
import { rawNameOf } from '../naming'
import { isRemoving } from '../removing'
import { aboutFoot } from './aboutFoot'
import { activatePage } from './activatePage'
import { brandTitle, faviconTag, logoImg, titleSuffix } from './brand'
import { escapeHtml, html, htmlTag } from './layout'

const HEADING = 'Backups'
const HOUR = 3_600_000

/** To the sign-in, and back here after it. */
export const signIn = () => new Response(null, { status: 303, headers: { location: '/login', 'cache-control': 'no-store', 'set-cookie': cookieHeader(NEXT_COOKIE, signNext('/backups'), 600) } })

// Not 404: Traefik puts its own not-found page in place of every 404, and this text would be lost
export const noSandbox = () => activatePage('<p class="error">You have no such sandbox.</p><p><a href="/backups">Backups</a></p>', 403, HEADING)
export const crossSite = () => activatePage('<p class="error">Cross-site request rejected.</p>', 403, HEADING)

// ---- What a POST did, for the page after it: in a cookie of our own making, since anyone can make up an address

const NOTE_COOKIE = 'p9m_backups'
const NOTE_SECONDS = 60
export interface Note { text: string; refused: boolean }

export function noteCookie(sub: string, { text, refused }: Note): string {
  return cookieHeader(NOTE_COOKIE, signValue({ note: text.slice(0, 500), refused, for: sub, until: Date.now() + NOTE_SECONDS * 1000 }), NOTE_SECONDS)
}

function noteIn(req: Request, sub: string): Note | null {
  const v = verifyValue<{ note?: unknown; refused?: unknown; for?: unknown; until?: unknown }>(getCookie(req, NOTE_COOKIE))
  if (!v || typeof v.note !== 'string' || v.for !== sub || typeof v.until !== 'number' || v.until < Date.now()) return null
  return { text: v.note, refused: v.refused === true }
}

// ---- Parts of it. Whatever comes from a file is escaped

export const shortName = (name: string) => rawNameOf(name) ?? name

const UTC = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' })

/** backups.js shows it in the browser's time zone. */
function time(at: string | number): string {
  const d = new Date(at)
  return isNaN(d.getTime()) ? escapeHtml(String(at)) : `<time datetime="${d.toISOString()}">${UTC.format(d)} UTC</time>`
}

function lasted(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000)), min = Math.floor(s / 60)
  if (min >= 60) return `${Math.floor(min / 60)} h ${min % 60} min`
  return [min ? `${min} min` : '', s % 60 ? `${s % 60} s` : ''].filter(Boolean).join(' ')
}

const warning = (inner: string) => `<p class="bk-warn">⚠ ${inner}</p>`
const row = (key: string, value: string, action = '') => `<div class="bk-row"><span class="bk-key">${key}</span><div class="bk-value">${value}</div>${action}</div>`
const hidden = (fields: Record<string, string>) => Object.entries(fields).map(([k, v]) => `<input type="hidden" name="${k}" value="${escapeHtml(v)}">`).join('')
const form = (fields: Record<string, string>, inner: string) => `<form method="post" action="/backups">${hidden(fields)}${inner}</form>`

/** When it is backed up, and the button; of one whose backups are off also what turning them on means. */
function whenForm(name: string, state: BackupState | null): string {
  const at = state && simple(state.schedule), cron = state && !at ? state.schedule.cron : ''
  const chosen = cron ? 'cron' : at && at.day !== null ? 'weekly' : 'daily'
  const choice = (value: string, label: string) => `<label class="check"><input type="radio" name="when" value="${value}"${value === chosen ? ' checked' : ''}> ${label}</label>`
  const on = state?.enabled === true
  return form({ sandbox: name, do: 'on' }, `<input type="hidden" name="tz" value="UTC" data-tz>
      <div class="bk-choices">${choice('daily', 'Every day')}${choice('weekly', 'Every week')}${choice('cron', 'Cron')}</div>
      <div class="bk-fields">
        <label class="bk-weekly">Day<select name="day">${[1, 2, 3, 4, 5, 6, 0].map(d => `<option value="${d}"${d === (at?.day ?? 1) ? ' selected' : ''}>${DAYS[d]}</option>`).join('')}</select></label>
        <label class="bk-time">Time<input type="time" name="time" value="${at?.time ?? '03:00'}"></label>
        <label class="bk-cron">Cron <small class="muted">minute hour day month weekday</small><input name="cron" value="${escapeHtml(cron)}" maxlength="100" placeholder="0 3 * * *" autocomplete="off" spellcheck="false"></label>
      </div>
      <p class="muted">Time zone: <span data-zone>UTC</span></p>
      ${on ? '' : '<p>At this time the sandbox stops, usually for a minute or two. What was only in memory is lost, and a container without a restart policy does not start again by itself. Its data goes, encrypted, to the storage the administrator set up.</p>'}
      <button class="primary">${on ? 'Save' : 'Turn on'}</button>`)
}

/** of: whose backup it is. inPlace: the sandbox's name, if it can be restored in place; failed: its last restore did */
function restoreForms(of: Record<string, string>, entry: BackupEntry, inPlace: string | null, failed = false): string {
  const fields = { ...of, do: 'restore', entry: entry.id }
  const short = inPlace === null ? '' : escapeHtml(shortName(inPlace))
  return `<details class="bk-more"><summary>Restore…</summary><div class="bk-form">
      <h3>As a new sandbox</h3>
      ${form({ ...fields, how: 'new' }, `<label>Its name<input name="name" required maxlength="63" pattern="[a-z0-9][a-z0-9_\\-]{0,62}" placeholder="${escapeHtml(inPlace === null ? 'shop-restored' : `${shortName(inPlace)}-restored`)}" autocomplete="off" autocapitalize="none" spellcheck="false"></label>
      <p class="muted">It is left stopped. Once it is started, its apps may write to the same outside database, or send the same mail.</p>
      <button class="primary">Restore as a new sandbox</button>`)}
      ${inPlace === null ? '' : `<details><summary>In place</summary>
      ${form({ ...fields, how: 'in_place' }, `<p>The sandbox goes back to ${time(entry.at)}. ${failed ? 'What the failed restore left in it is not backed up.' : 'What it holds now is backed up first, and that is kept for seven days.'}</p>
      <label>Type <code>${short}</code> to confirm<input name="name" required autocomplete="off" autocapitalize="none" spellcheck="false"></label>
      <button class="danger">Restore in place</button>`)}
      </details>`}
    </div></details>`
}

/** held: for a restore that failed, with this backup of what it held before */
function entryRow(entry: BackupEntry, restore: string, held?: string): string {
  const what = entry.id === held ? 'what it held before the restore that failed'
    : entry.safetyUntil ? `what it held before a restore, kept until ${time(entry.safetyUntil)}` : ''
  return `<li class="bk-entry"><span>${time(entry.at)}${what ? ` <span class="muted">${what}</span>` : ''}</span>${restore}</li>`
}

function lastText({ last, backups }: BackupState, said: (s: string) => string): string {
  if (!last) return 'None yet'
  const message = last.message ? said(last.message) : ''
  if (last.result === 'failed' || last.result === 'missed') return warning(`${last.result === 'failed' ? 'Failed' : 'Missed'}, ${time(last.at)}${message ? `: ${message}` : ''}`)
  if (last.result === 'nothing_new') return `${time(last.at)}: nothing new`
  // Its entry is from just before it was started again
  const made = backups[0], stopped = made && Math.abs(Date.parse(last.at) - Date.parse(made.at)) < HOUR ? made.stoppedMs : null
  return `${time(last.at)}${stopped === null ? '' : `, stopped for ${lasted(stopped)}`}${message ? warning(message) : ''}`
}

function restoreText(r: RestoreResult, said: (s: string) => string): string {
  const message = r.message ? said(r.message) : '', as = r.as ? ` as <b>${escapeHtml(shortName(r.as))}</b>` : ''
  const of = r.backupAt ? `the backup of ${time(r.backupAt)}` : ''
  if (r.result === 'failed') return warning(`Restoring${of ? ` ${of}` : ''}${as} failed, ${time(r.at)}${message ? `: ${message}` : ''}`)
  return `${as ? `Restored${as}${of ? ` from ${of}` : ''}` : `Restored${of ? ` to ${of}` : ''}`}, ${time(r.at)}${message ? warning(message) : ''}`
}

/** What is being done with it; null: nothing. */
function doing(name: string): string | null {
  const job = jobOf(name), asked = askedOf(name)
  if (job === 'restore') return 'Being restored'
  if (asked === 'restore') return 'Waiting for its turn to be restored'
  if (job === 'stopped') return 'Being backed up'
  if (job === 'ahead') return asked ? 'Being backed up: most of it is uploaded first, while it still runs' : 'Uploading for the next backup, while it runs'
  // Held for a backup that was cut off, until it is started again
  return asked ? 'Waiting for its turn to be backed up' : underWay(name) ? 'Being backed up' : null
}
const doingLine = (what: string) => `<p><span class="status starting" data-doing>${what}</span></p>`
const makingLines = (backupId: string, owner: string) => beingMade(backupId, owner).map(n => doingLine(`Being restored as <b>${escapeHtml(shortName(n))}</b>`)).join('')

// ---- A sandbox

const section = (name: string, head: string, body: string) => `<section class="bk-box" data-box="${escapeHtml(name)}">
  <div class="bk-head"><h2>${escapeHtml(shortName(name))}</h2>${head}</div>
  ${body}
</section>`

function stateHead(name: string, state: BackupState | null): string {
  const on = state?.enabled === true
  const when = (s: Schedule) => `<span>${escapeHtml(describe(s))} <span class="muted">${escapeHtml(s.timeZone)}</span></span>`
  const off = on ? form({ sandbox: name, do: 'off' }, '<p class="muted">The backups it has are kept.</p><button>Turn off</button>') : ''
  return `<span class="bk-state${on ? ' on' : ''}">${on ? 'On' : 'Off'}</span>${on ? when(state.schedule) : ''}
    <details class="bk-more"><summary>${on ? 'Change…' : 'Turn on…'}</summary><div class="bk-form">${whenForm(name, state)}${off}</div></details>`
}

function sandboxPart(name: string, owner: string, said: (s: string) => string): string {
  if (isRemoving(name)) return section(name, '', '<p class="muted">Being deleted</p>')
  const state = backupState(name), hold = holdOf(name), failed = restoreFailed(name), what = doing(name)
  const reason = hold?.failed ? `: ${said(hold.failed)}` : ''
  const lines = [what ? doingLine(what) : '']
  // A new one, made from a backup
  if (!state && hold?.reason === 'restore') {
    if (failed) lines.push(warning(`It could not be made from a backup${reason}. It has to be deleted.`))
    return section(name, '', lines.join(''))
  }
  if (failed) lines.push(warning(`Its last restore did not finish${reason}. It stays stopped until one of its backups is restored.`))
  if (mountsOf(name).length) lines.push(`<p class="muted">Not backed up: the server's folders mounted into it</p>`)
  if (state) {
    const free = underWay(name) === null
    const now = free && !hold ? form({ sandbox: name, do: 'now' }, '<button>Back up now</button>') : ''
    const entries = state.backups.map(b => entryRow(b, free ? restoreForms({ sandbox: name }, b, name, failed) : '', failed ? hold?.safety : undefined))
    lines.push(makingLines(state.backupId, owner), row('Last', lastText(state, said), now))
    if (entries.length) lines.push(row('Backups', `<ul>${entries.join('')}</ul>`))
    if (state.lastRestore) lines.push(row('Restore', restoreText(state.lastRestore, said)))
  }
  return section(name, stateHead(name, state), lines.join('\n  '))
}

function deletedPart(d: DeletedSandbox, { keepDeletedMs }: BackupConfig, said: (s: string) => string): string {
  const until = Date.parse(d.deletedAt) + keepDeletedMs
  const entries = d.backups.map(b => entryRow(b, restoreForms({ deleted: d.backupId }, b, null)))
  return section(d.name, `<span class="muted">Deleted ${time(d.deletedAt)}${isNaN(until) ? '' : `, its backups are kept until ${time(until)}`}</span>`, [
    makingLines(d.backupId, d.owner),
    row('Backups', `<ul>${entries.join('')}</ul>`),
    d.lastRestore ? row('Restore', restoreText(d.lastRestore, said)) : '',
  ].join('\n  '))
}

/** One that cannot be shown does not take the others with it. */
function partOrProblem(name: string, part: () => string): string {
  try { return part() } catch (err) {
    console.error(`[backup] ${name} on the Backups page:`, err instanceof Error ? err.message : err)
    return section(name, '', warning('Its backups cannot be told: what Purgatorium noted about them is damaged. Ask the administrator.'))
  }
}

export function backupsPage(req: Request, session: Session, config: BackupConfig): Response {
  const actor: Actor = { kind: 'session', sub: session.sub }
  const said = (s: string) => escapeHtml(hideRepository(String(s), config))
  const live = sandboxesFor(actor).sort((a, b) => a.name < b.name ? -1 : 1)
  const ids = new Set(live.map(({ name }) => { try { return backupState(name)?.backupId } catch { return undefined } }))
  let deleted = ''
  try { deleted = deletedFor(actor).filter(d => !ids.has(d.backupId)).map(d => partOrProblem(d.name, () => deletedPart(d, config, said))).join('\n') } catch (err) {
    console.error('[backup] the Backups page:', err instanceof Error ? err.message : err)
    deleted = warning('The backups of deleted sandboxes cannot be told. Ask the administrator.')
  }
  const list = `${live.map(e => partOrProblem(e.name, () => sandboxPart(e.name, e.owner, said))).join('\n') || '<p class="muted">You have no sandboxes.</p>'}
${deleted && `<h2 class="bk-deleted">Deleted sandboxes</h2>\n${deleted}`}`
  const note = noteIn(req, session.sub)
  const name = brandTitle()
  const res = html(`<!DOCTYPE html>
${htmlTag(session.sub)}
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${HEADING}${titleSuffix()}</title><link rel="stylesheet" href="/assets/style.css">
${faviconTag()}</head>
<body class="backups">
<header class="topbar">
  <span class="brand">${logoImg(20)}${name ? escapeHtml(name) : ''}</span>
  <span class="bk-sub muted">${escapeHtml(session.sub)}</span>
  <form method="post" action="/logout"><button class="link">Sign out</button></form>
</header>
<main>
<h1>${HEADING}</h1>
${note ? `<p class="bk-note${note.refused ? ' refused' : ''}" role="status">${escapeHtml(note.text)}</p>` : ''}
<p class="muted">Times are in <span data-zone>UTC</span>.</p>
<div data-boxes${list.includes(' data-doing>') ? ' data-busy' : ''}>
${list}
</div>
</main>
${aboutFoot('footer')}
<script src="/assets/backups.js" defer></script>
</body></html>`)
  if (note) res.headers.append('set-cookie', cookieHeader(NOTE_COOKIE, '', 0))
  return res
}
