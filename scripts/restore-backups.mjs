#!/usr/bin/env node
// Brings sandboxes back from their backups after the server was lost: on a new server with the old one's BACKUP_*
// settings. In the Purgatorium container, as the admin (docs: backups.md):
//   docker compose exec p9m node /app/scripts/restore-backups.mjs list
//   docker compose exec p9m node /app/scripts/restore-backups.mjs restore <sandbox>... | --all [--old-server-is-gone]
//   docker compose exec p9m node /app/scripts/restore-backups.mjs old-server-is-gone <sandbox>... | --all
// Each comes back under its former name and owner, left stopped. Unless --old-server-is-gone says that the old server
// will never write to the repository again, this server makes and forgets none of their backups, until old-server-is-gone
// says so later. The work is done by services/backup/serverRestore.ts.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SELF = fileURLToPath(import.meta.url)
// Purgatorium's code is TypeScript: run through tsx, as the server is (ecosystem.config.cjs)
const TSX = path.join(path.dirname(SELF), '..', 'node_modules', '.bin', 'tsx')
const usage = 'usage: restore-backups list | restore <sandbox>... [--old-server-is-gone] | restore --all [--old-server-is-gone] | old-server-is-gone <sandbox>... | old-server-is-gone --all'

/** What is printed comes from the repository too: no control character, and no line of its own, reaches the terminal. */
export const printable = text => String(text).replace(/[\x00-\x1f\x7f-\x9f]/g, '?')
const die = (message, code = 1) => { console.error(`restore-backups: ${printable(message)}`); process.exit(code) }
const say = text => console.log(printable(text))

/**
 * Reports what this script did to the audit log, through the server (POST /audit/events with ADMIN_TOKEN): the script
 * never writes the log itself. A failure is said on stderr and never stops or holds up the work for long.
 */
export async function postAuditEvent(event, timeoutMs = 5000) {
  // The server takes only strings, numbers and booleans in detail: anything else as text (an Error, an object), so the
  // event is not refused for it; an empty value is left out
  if (event.detail) {
    event = { ...event, detail: Object.fromEntries(Object.entries(event.detail).filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => [k, ['string', 'number', 'boolean'].includes(typeof v) ? v : String(v)])) }
  }
  const stop = new AbortController()
  const timer = setTimeout(() => stop.abort(), timeoutMs)
  const gaveUp = new Promise((_resolve, reject) => stop.signal.addEventListener('abort', () => reject(new Error(`no answer in ${timeoutMs / 1000} s`))))
  const send = async () => {
    if (!process.env.ADMIN_TOKEN) throw new Error('ADMIN_TOKEN is not set')
    const res = await fetch(`${process.env.P9M_INTERNAL_API ?? 'http://127.0.0.1:3000'}/audit/events`, {
      method: 'POST',
      headers: { authorization: `Bearer ${process.env.ADMIN_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify(event),
      signal: stop.signal,
    })
    if (!res.ok) {
      const json = await res.json().catch(() => ({}))
      throw new Error(typeof json.error === 'string' ? `${res.status}: ${json.error}` : String(res.status))
    }
  }
  try {
    await Promise.race([send(), gaveUp])
  } catch (err) {
    console.error(`audit: not recorded (${printable(err instanceof Error ? err.message : String(err))})`)
  } finally {
    clearTimeout(timer)
  }
}

/** The command line, or null when it is not one this does. */
export function parse(argv) {
  const [command, ...rest] = argv
  const flags = rest.filter(a => a.startsWith('--')), names = rest.filter(a => !a.startsWith('--'))
  if (flags.some(f => f !== '--all' && f !== '--old-server-is-gone')) return null
  const all = flags.includes('--all'), oldServerIsGone = flags.includes('--old-server-is-gone')
  if (command === 'list' && !rest.length) return { command, names, all, oldServerIsGone }
  if (command === 'restore' && (all ? !names.length : names.length > 0)) return { command, names, all, oldServerIsGone }
  if (command === 'old-server-is-gone' && !oldServerIsGone && (all ? !names.length : names.length > 0)) return { command, names, all, oldServerIsGone }
  return null
}

function table(rows) {
  const widths = rows[0].map((_, i) => Math.max(...rows.map(r => r[i].length)))
  for (const r of rows) say(r.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd())
}

async function main(opts) {
  const { confirmOldServerGone, listServerBackups, restoreServerBackups } = await import('../services/backup/serverRestore.ts')
  if (opts.command === 'old-server-is-gone') {
    const outcomes = confirmOldServerGone(opts.all ? { all: true } : { names: opts.names })
    if (!outcomes.length) say('No sandbox here waits for that.')
    for (const o of outcomes) say(`${o.name ?? o.asked}: ${o.ok ? o.message : `FAILED: ${o.message}`}`)
    if (outcomes.some(o => !o.ok)) process.exitCode = 1
    return
  }
  if (opts.command === 'list') {
    const list = await listServerBackups()
    if (!list.length) { say('The repository has no backups of sandboxes.'); return }
    table([['SANDBOX', 'OWNER', 'NEWEST BACKUP', 'BACKUP ID', 'HERE'], ...list.map(b => [b.name, b.owner, b.at, b.backupId, b.here ?? ''])])
    return
  }

  // Ctrl-C: the sandbox being loaded stays held, as failed, and the others are not begun
  const stop = new AbortController()
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      if (stop.signal.aborted) return
      console.error('Stopping: the sandbox being restored is left held, as failed; the others are not restored.')
      stop.abort(new Error('Stopped by the administrator'))
    })
  }
  await postAuditEvent({ action: 'server.restore.started', outcome: 'ok', detail: { sandboxes: opts.all ? 'all' : opts.names.join(' '), old_server_is_gone: opts.oldServerIsGone } })
  let outcomes
  try {
    outcomes = await restoreServerBackups(opts.all ? { all: true } : { names: opts.names }, { oldServerIsGone: opts.oldServerIsGone, signal: stop.signal, say }, {})
  } catch (err) {
    await postAuditEvent({ action: 'server.restore.finished', outcome: 'failed', detail: { message: err instanceof Error ? err.message : String(err) } })
    throw err
  }
  const done = outcomes.filter(o => o.ok).length
  // One event per sandbox asked for, sent together: a server that does not answer holds this up once, not per sandbox
  await Promise.all(outcomes.map(o => postAuditEvent({
    action: 'backup.restore', outcome: o.ok ? 'ok' : 'failed',
    target: { kind: 'sandbox', name: String(o.name ?? o.asked).slice(0, 200) }, detail: { how: 'lost server', message: o.message },
  })))
  await postAuditEvent({ action: 'server.restore.finished', outcome: done === outcomes.length ? 'ok' : 'failed', detail: { restored: done, failed: outcomes.length - done } })
  say('')
  for (const o of outcomes) {
    say(`${o.name ?? o.asked}: ${o.ok ? o.message : `FAILED: ${o.message}`}`)
    for (const note of o.notes) say(`  - ${note}`)
  }
  say('')
  say(`${done} restored, ${outcomes.length - done} not.`)
  if (done) {
    say("They are stopped: each starts with its Start button, or when someone opens one of its addresses. Their certificates, keys and tokens are new: a project tied to one with /p9m:init needs it again.")
    if (!opts.oldServerIsGone) say('Their backups are off, and this server makes and forgets none of them, so that it and the old one never both write for them. Once the old server is gone for good: restore-backups old-server-is-gone <sandbox>... (or --all).')
  }
  if (done < outcomes.length) process.exitCode = 1
}

// Run as a command, not when a test imports it
if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const opts = parse(process.argv.slice(2))
  if (!opts) die(usage, 2)
  if (process.env.P9M_UNDER_TSX) {
    await main(opts).catch(err => die(err instanceof Error ? err.message : String(err)))
  } else {
    const child = spawn(TSX, [SELF, ...process.argv.slice(2)], { stdio: 'inherit', env: { ...process.env, P9M_UNDER_TSX: '1' } })
    // Ctrl-C reaches both from the terminal: this one waits until the other has stopped
    process.on('SIGINT', () => {})
    process.on('SIGTERM', () => child.kill('SIGTERM'))
    child.on('error', err => die(`cannot run ${TSX}: ${err.message}`))
    child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)))
  }
}
