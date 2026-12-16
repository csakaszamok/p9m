// Checks the hash chain of the audit log files (data/audit/YYYY-MM.jsonl) with nothing but Node,
// so an auditor can run it on a copy of the files:  node scripts/verify-audit.mjs <dir>
// Prints the result as one line of JSON and a plain sentence. Exit 0: whole, 1: broken, 2: a wrong command line, a
// folder that is not there or one without a month file (a mistyped path must not read as an all-clear).
// It carries its own copy of canonical() and hashOf() from services/audit/event.ts; a test keeps the two equal.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const ZERO_HASH = '0'.repeat(64)
const MONTH_FILE = /^\d{4}-\d{2}\.jsonl$/

function sorted(value) {
  if (Array.isArray(value)) return value.map(sorted)
  if (value && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = sorted(value[key])
    return out
  }
  return value
}

export const canonical = value => JSON.stringify(sorted(value))

export const hashOf = (prev, withoutHash) => crypto.createHash('sha256').update(prev + '\n' + canonical(withoutHash)).digest('hex')

// Calls onLine(text) for every line of the file, reading it in 64 KiB chunks (a file is never held whole).
export function eachLine(file, onLine) {
  const fd = fs.openSync(file, 'r')
  try {
    const chunk = Buffer.alloc(64 * 1024)
    let rest = Buffer.alloc(0)
    for (;;) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, null)
      if (n === 0) break
      rest = Buffer.concat([rest, chunk.subarray(0, n)])
      let start = 0
      for (let nl = rest.indexOf(0x0a, start); nl !== -1; nl = rest.indexOf(0x0a, start)) {
        if (onLine(rest.subarray(start, nl).toString('utf8')) === false) return
        start = nl + 1
      }
      rest = rest.subarray(start)
    }
    if (rest.length) onLine(rest.toString('utf8'))
  } finally {
    fs.closeSync(fd)
  }
}

export function verifyAuditDir(dir) {
  const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => MONTH_FILE.test(f)).sort() : []
  const result = { ok: true, files: names.length, events: 0, first_seq: null, last_seq: null, last_hash: null, after_prune: false }
  let prevHash = null, prevSeq = null
  for (const name of names) {
    let lineNo = 0
    let reason = null
    eachLine(path.join(dir, name), text => {
      lineNo++
      let ev
      try { ev = JSON.parse(text) } catch { reason = 'json'; return false }
      if (!ev || typeof ev !== 'object' || typeof ev.hash !== 'string' || typeof ev.prev !== 'string' || !Number.isInteger(ev.seq)) { reason = 'json'; return false }
      if (prevHash === null) {
        result.first_seq = ev.seq
        result.after_prune = ev.seq !== 1
        if (!result.after_prune && ev.prev !== ZERO_HASH) { reason = 'prev'; return false }
      } else if (ev.prev !== prevHash) { reason = 'prev'; return false }
      const { hash, ...body } = ev
      if (hashOf(ev.prev, body) !== hash) { reason = 'hash'; return false }
      if (prevSeq !== null && ev.seq !== prevSeq + 1) { reason = 'seq'; return false }
      prevHash = hash
      prevSeq = ev.seq
      result.events++
    })
    if (reason) return { ...result, ok: false, broken: { file: name, line: lineNo, reason } }
  }
  result.last_seq = prevSeq
  result.last_hash = prevHash
  return result
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  const dir = process.argv[2]
  if (!dir || process.argv.length > 3) {
    console.error('usage: node verify-audit.mjs <audit directory>')
    process.exit(2)
  }
  const r = verifyAuditDir(dir)
  if (r.files === 0) {
    const missing = !fs.existsSync(dir)
    console.log(JSON.stringify({ ...r, ok: false, error: missing ? 'no such folder' : 'no month file' }))
    console.log(missing ? `No such folder: ${dir}.` : `No month file (YYYY-MM.jsonl) in ${dir}.`)
    process.exit(2)
  }
  console.log(JSON.stringify(r))
  if (r.ok) {
    console.log(`The chain is whole: ${r.events} events in ${r.files} files${r.after_prune ? ', starting after older events were pruned' : ''}.`)
  } else {
    console.log(`The chain is broken in ${r.broken.file} at line ${r.broken.line} (${r.broken.reason}).`)
    process.exit(1)
  }
}
