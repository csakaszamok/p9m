import fs from 'fs'
import path from 'path'
import { execFile } from 'child_process'
import { verifyAuditDir } from '../../scripts/verify-audit.mjs'
import type { VerifyResult } from '../../scripts/verify-audit.mjs'
import { auditDir } from './index'

export type { VerifyResult }

/** Checks the hash chain of the month files in dir; the check itself lives in a script that runs without Purgatorium. */
export function verifyAudit(dir: string = auditDir()): VerifyResult {
  return verifyAuditDir(dir)
}

/** The script, where the image has it (/app/scripts) and in a checkout */
const SCRIPT = () => path.join(process.cwd(), 'scripts', 'verify-audit.mjs')
const TIME_LIMIT_MS = 10 * 60_000
const EMPTY: VerifyResult = { ok: true, files: 0, events: 0, first_seq: null, last_seq: null, last_hash: null, after_prune: false }

let running: Promise<VerifyResult> | null = null

/**
 * The same check in a child process (hashing a big log would hold up every request meanwhile), one at a time: a call
 * while one runs gets that one. A log with no month file yet (a new install) is whole with 0 events. Rejects when the
 * check cannot run, takes too long or answers no result.
 */
export function verifyAuditInChild(dir: string = auditDir(), o: { script?: string; timeoutMs?: number } = {}): Promise<VerifyResult> {
  if (running) return running
  running = checkInChild(dir, o)
    // A last line not JSON in the newest file can be an event being appended right now: checked once more. A file that
    // is truly cut stays broken (the stand-alone script answers as before)
    .then(r => r.broken?.reason === 'json' && r.broken.file === newestFile(dir) ? checkInChild(dir, o) : r)
    .finally(() => { running = null })
  return running
}

function newestFile(dir: string): string | undefined {
  try { return fs.readdirSync(dir).filter(f => /^\d{4}-\d{2}\.jsonl$/.test(f)).sort().at(-1) } catch { return undefined }
}

function checkInChild(dir: string, o: { script?: string; timeoutMs?: number }): Promise<VerifyResult> {
  return new Promise<VerifyResult>((resolve, reject) => {
    execFile(process.execPath, [o.script ?? SCRIPT(), dir], { timeout: o.timeoutMs ?? TIME_LIMIT_MS, maxBuffer: 1024 * 1024, windowsHide: true }, (err, stdout) => {
      const code = err ? (err as { code?: unknown }).code : 0
      let r: (VerifyResult & { error?: string }) | null = null
      try { r = JSON.parse(String(stdout).split('\n')[0]) } catch { /* no result */ }
      if (err?.killed) return reject(new Error('the check took too long'))
      if (r && code === 0 && r.ok) return resolve(r)
      if (r && code === 1 && !r.ok) return resolve(r)
      if (r && code === 2 && r.files === 0 && r.error) return resolve({ ...EMPTY })
      reject(new Error(err ? err.message.split('\n')[0] : 'no result'))
    })
  })
}
