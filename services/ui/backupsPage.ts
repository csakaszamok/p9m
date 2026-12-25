// The page where the owners of sandboxes manage their backups (GET and POST /backups)
import type { Session } from '../session'
import { cookieHeader, getCookie } from '../cookies'
import { readNote, signNote } from '../noteCookie'
import { signNext } from '../appAccess/sign'
import { NEXT_COOKIE } from '../appAccess/start'
import { DAYS, describe, simple, type Schedule } from '../backup/schedule'
import { storedOf, type BackupEntry, type BackupState } from '../backup/state'
import type { PageDeleted, PageSandbox } from '../backup/view'
import { executor } from '../executor'
import { AS_NEW_TEXT, beingMadeText, DAMAGED, entryNote, failedText, FOREIGN_TEXT, KEPT_TEXT, lastText, NOT_BACKED_UP, QEMU_NO_BACKUPS, restoreText, shortName, sizeText, storedText, TURN_ON_TEXT, type Words } from '../backup/words'
import { aboutFoot } from './aboutFoot'
import { activatePage } from './activatePage'
import { moreDetails } from './more'
import { brandTitle, faviconTag, logoImg, titleSuffix } from './brand'
import { escapeHtml, html, htmlTag } from './layout'

const HEADING = 'Backups'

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
  return cookieHeader(NOTE_COOKIE, signNote({ note: text.slice(0, 500), refused, for: sub, until: Date.now() + NOTE_SECONDS * 1000 }), NOTE_SECONDS)
}

function noteIn(req: Request, sub: string): Note | null {
  const v = readNote<{ note?: unknown; refused?: unknown; for?: unknown; until?: unknown }>(getCookie(req, NOTE_COOKIE))
  if (!v || typeof v.note !== 'string' || v.for !== sub || typeof v.until !== 'number' || v.until < Date.now()) return null
  return { text: v.note, refused: v.refused === true }
}

// ---- Parts of it, from what the executor tells (backup.page): whatever comes from a file is escaped

export { shortName }

const UTC = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' })

/** backups.js shows it in the browser's time zone. */
function time(at: string | number): string {
  const d = new Date(at)
  return isNaN(d.getTime()) ? escapeHtml(String(at)) : `<time datetime="${d.toISOString()}">${UTC.format(d)} UTC</time>`
}

const warning = (inner: string) => `<p class="bk-warn">⚠ ${inner}</p>`

const htmlWords = (said: (s: string) => string): Words => ({ time, said, name: n => `<b>${escapeHtml(shortName(n))}</b>`, warning })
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
      ${on ? '' : `<p>${TURN_ON_TEXT}</p>`}
      <button class="primary">${on ? 'Save' : 'Turn on'}</button>`)
}

/** of: whose backup it is. inPlace: the sandbox's name, if it can be restored in place; failed: its last restore did.
 * removed: the name of a removed sandbox, whose own name may be chosen; the server names a new one otherwise */
function restoreForms(of: Record<string, string>, entry: BackupEntry, inPlace: string | null, failed = false, removed?: string): string {
  const fields = { ...of, do: 'restore', entry: entry.id }
  const short = inPlace === null ? '' : escapeHtml(shortName(inPlace))
  return `<details class="bk-more"><summary>Restore…</summary><div class="bk-form">
      <h3>As a new sandbox</h3>
      ${form({ ...fields, how: 'new' }, `${removed === undefined ? '' : `<label class="check"><input type="checkbox" name="old" value="1"> Under its old name, <b>${escapeHtml(shortName(removed))}</b></label>`}
      <p class="muted">${AS_NEW_TEXT}</p>
      <button class="primary">Restore as a new sandbox</button>`)}
      ${inPlace === null ? '' : `<details><summary>In place</summary>
      ${form({ ...fields, how: 'in_place' }, `<p>The sandbox goes back to ${time(entry.at)}. ${failed ? 'What the failed restore left in it is not backed up.' : 'What it holds now is backed up first, and that is kept for seven days.'}</p>
      <label>Type <code>${short}</code> to confirm<input name="name" required autocomplete="off" autocapitalize="none" spellcheck="false"></label>
      <button class="danger">Restore in place</button>`)}
      </details>`}
    </div></details>`
}

function entryRow(entry: BackupEntry, restore: string, held?: string): string {
  const what = entryNote(entry, held, { time }), size = sizeText(entry)
  return `<li class="bk-entry"><span>${time(entry.at)}${size ? ` <span class="muted bk-size">${size}</span>` : ''}${what ? ` <span class="muted">${what}</span>` : ''}</span>${restore}</li>`
}

/** About what the backups take in the storage; '' when restic did not say */
function storedLine(backups: BackupEntry[]): string {
  const stored = storedOf(backups)
  return stored === null ? '' : `<span class="muted">${storedText(stored)}</span>`
}


const entryList = (rows: string[]) => moreDetails(rows, 'backups', list => `<ul>${list}</ul>`)

/** One with work under way or with a problem is shown however far down the page it is */
function mustShow(part: PageSandbox): boolean {
  if ('removing' in part || 'damaged' in part) return true
  if ('qemu' in part) return false
  const { state, hold, failed, doing, beingMade } = part
  const last = state?.last?.result
  return !!(hold || failed || doing || beingMade.length || last === 'failed' || last === 'missed' || state?.lastRestore?.result === 'failed')
}

const doingLine = (what: string) => `<p><span class="status starting" data-doing>${what}</span></p>`
const makingLines = (names: string[], w: Words) => names.map(n => doingLine(beingMadeText(n, w))).join('')

// ---- A sandbox

const section = (name: string, head: string, body: string) => `<section class="bk-box" data-box="${escapeHtml(name)}">
  <div class="bk-head"><h2>${escapeHtml(shortName(name))}</h2>${head}</div>
  ${body}
</section>`

function stateHead(name: string, state: BackupState | null): string {
  const on = state?.enabled === true
  const when = (s: Schedule) => `<span>${escapeHtml(describe(s))} <span class="muted">${escapeHtml(s.timeZone)}</span></span>`
  const off = on ? form({ sandbox: name, do: 'off' }, `<p class="muted">${KEPT_TEXT}</p><button>Turn off</button>`) : ''
  // Brought back from another server's backups: they cannot be turned on here yet
  if (state?.foreign) return `<span class="bk-state">Off</span>${storedLine(state.backups)}`
  return `<span class="bk-state${on ? ' on' : ''}">${on ? 'On' : 'Off'}</span>${on ? when(state.schedule) : ''}${state ? storedLine(state.backups) : ''}
    <details class="bk-more"><summary>${on ? 'Change…' : 'Turn on…'}</summary><div class="bk-form">${whenForm(name, state)}${off}</div></details>`
}

function sandboxPart(part: PageSandbox, w: Words): string {
  const { name } = part
  if ('removing' in part) return section(name, '', '<p class="muted">Being deleted</p>')
  if ('damaged' in part) return section(name, '', warning(`${DAMAGED}. Ask the administrator.`))
  // No form: nothing can be turned on, made or restored in place (as new, from a backup of another, is on the deleted ones' part)
  if ('qemu' in part) return section(name, '<span class="bk-state">Off</span>', `<p class="muted">${QEMU_NO_BACKUPS}</p>`)
  const { state, hold, failed, doing: what } = part
  const lines = [what ? doingLine(what) : '']
  // A new one, made from a backup
  if (!state && hold?.reason === 'restore') {
    if (failed) lines.push(warning(failedText(true, hold, w)))
    return section(name, '', lines.join(''))
  }
  if (failed) lines.push(warning(failedText(false, hold, w)))
  if (part.mounts) lines.push(`<p class="muted">${NOT_BACKED_UP}</p>`)
  if (state?.foreign) lines.push(`<p class="muted">${FOREIGN_TEXT}</p>`)
  if (state) {
    const { free } = part
    const now = free && !hold && !state.foreign ? form({ sandbox: name, do: 'now' }, '<button>Back up now</button>') : ''
    const inPlace = state.foreign && !failed ? null : name
    const entries = state.backups.map(b => entryRow(b, free ? restoreForms({ sandbox: name }, b, inPlace, failed) : '', failed ? hold?.safety : undefined))
    lines.push(makingLines(part.beingMade, w), row('Last', lastText(state, w), now))
    if (entries.length) lines.push(row('Backups', entryList(entries)))
    if (state.lastRestore) lines.push(row('Restore', restoreText(state.lastRestore, w)))
  }
  return section(name, stateHead(name, state), lines.join('\n  '))
}

function deletedPart(d: PageDeleted, keepDeletedMs: number, w: Words): string {
  const until = Date.parse(d.deletedAt) + keepDeletedMs
  const entries = d.backups.map(b => entryRow(b, restoreForms({ deleted: d.backupId }, b, null, false, d.nameFree ? d.name : undefined)))
  return section(d.name, `<span class="muted">Deleted ${time(d.deletedAt)}${isNaN(until) ? '' : `, its backups are kept until ${time(until)}`}</span>${storedLine(d.backups)}`, [
    makingLines(d.beingMade, w),
    row('Backups', entryList(entries)),
    d.lastRestore ? row('Restore', restoreText(d.lastRestore, w)) : '',
  ].join('\n  '))
}

/** One that cannot be shown does not take the others with it. */
function partOrProblem(name: string, part: () => string): string {
  try { return part() } catch (err) {
    console.error(`[backup] ${name} on the Backups page:`, err instanceof Error ? err.message : err)
    return section(name, '', warning(`${DAMAGED}. Ask the administrator.`))
  }
}

/** keepDeletedMs: how long a deleted sandbox's backups are kept (backup.config) */
export async function backupsPage(req: Request, session: Session, keepDeletedMs: number): Promise<Response> {
  // restic's messages come without where the storage is: escaped only
  const w = htmlWords(s => escapeHtml(String(s)))
  const page = await executor().call({ sub: session.sub, role: session.role, via: 'session' }, 'backup.page', {})
  const deleted = page.deleted === null ? warning('The backups of deleted sandboxes cannot be told. Ask the administrator.')
    : moreDetails(page.deleted.map(d => partOrProblem(d.name, () => deletedPart(d, keepDeletedMs, w))), 'deleted sandboxes', rows => rows, (_, i) => page.deleted![i].beingMade.length > 0 || page.deleted![i].lastRestore?.result === 'failed')
  const sandboxes = moreDetails(page.sandboxes.map(e => partOrProblem(e.name, () => sandboxPart(e, w))), 'sandboxes', rows => rows, (_, i) => mustShow(page.sandboxes[i]))
  const list = `${sandboxes || '<p class="muted">You have no sandboxes.</p>'}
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
