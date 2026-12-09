#!/usr/bin/env node
// Brings sandboxes back from their backups after the server was lost: on a new server with the old one's BACKUP_*
// settings. In the Purgatorium container, as the admin (docs: backups.md):
//   docker compose exec p9m node /app/scripts/restore-backups.mjs list
//   docker compose exec p9m node /app/scripts/restore-backups.mjs restore <sandbox>... | --all [--old-server-is-gone]
// Each comes back under its former name and owner, left stopped. Their backups stay off unless --old-server-is-gone says
// that the old server will never write to the repository again. The work is done by services/backup/serverRestore.ts.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SELF = fileURLToPath(import.meta.url)
// Purgatorium's code is TypeScript: run through tsx, as the server is (ecosystem.config.cjs)
const TSX = path.join(path.dirname(SELF), '..', 'node_modules', '.bin', 'tsx')
const usage = 'usage: restore-backups list | restore <sandbox>... [--old-server-is-gone] | restore --all [--old-server-is-gone]'

const die = (message, code = 1) => { console.error(`restore-backups: ${message}`); process.exit(code) }
// What is printed comes from the repository too: no control characters reach the terminal
const say = text => console.log(String(text).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '?'))

/** The command line, or null when it is not one this does. */
export function parse(argv) {
  const [command, ...rest] = argv
  const flags = rest.filter(a => a.startsWith('--')), names = rest.filter(a => !a.startsWith('--'))
  if (flags.some(f => f !== '--all' && f !== '--old-server-is-gone')) return null
  const all = flags.includes('--all'), oldServerIsGone = flags.includes('--old-server-is-gone')
  if (command === 'list' && !rest.length) return { command, names, all, oldServerIsGone }
  if (command === 'restore' && (all ? !names.length : names.length > 0)) return { command, names, all, oldServerIsGone }
  return null
}

function table(rows) {
  const widths = rows[0].map((_, i) => Math.max(...rows.map(r => r[i].length)))
  for (const r of rows) say(r.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd())
}

async function main(opts) {
  const { listServerBackups, restoreServerBackups } = await import('../services/backup/serverRestore.ts')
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
  const outcomes = await restoreServerBackups(opts.all ? { all: true } : { names: opts.names }, { oldServerIsGone: opts.oldServerIsGone, signal: stop.signal, say }, {})
  say('')
  for (const o of outcomes) {
    say(`${o.name ?? o.asked}: ${o.ok ? o.message : `FAILED: ${o.message}`}`)
    for (const note of o.notes) say(`  - ${note}`)
  }
  const done = outcomes.filter(o => o.ok).length
  say(`\n${done} restored, ${outcomes.length - done} not.`)
  if (done) {
    say("They are stopped: each starts with its Start button, or when someone opens one of its addresses. Their certificates, keys and tokens are new: a project tied to one with /p9m:init needs it again.")
    if (!opts.oldServerIsGone) say('Their backups are off, so that this server and the old one never both write for them. Once the old server is gone for good, turn them on on each one\'s Backups page (or PUT /sandboxes/<name>/backups).')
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
