import fs from 'fs'
import path from 'path'
import { CONSENT, CONSENT_HOURS, copyConsent, dirOf, LOG, type CopyConsent, type CopyRecord } from '../copyConsent'
import { readSandboxFileIfAny, writeSandboxFile } from '../sandboxFs'
import { WEB_READS } from '../webUser'

/** Who may copy a sandbox and who did (copyConsent.ts reads it): written here. */

export function grantCopyConsent(name: string, by: string, now = Date.now()): CopyConsent {
  const consent = { by, at: new Date(now).toISOString(), expires: new Date(now + CONSENT_HOURS * 3600_000).toISOString() }
  writeSandboxFile(dirOf(name), CONSENT, JSON.stringify(consent), WEB_READS)
  console.log(`[copy] ${name}: ${by} allowed a copy until ${consent.expires}`)
  return consent
}

export function withdrawCopyConsent(name: string): void {
  fs.rmSync(path.join(dirOf(name), CONSENT), { force: true })
}

/** Uses the permission up: true when there was one. It holds for one copy. */
export function takeCopyConsent(name: string, now = Date.now()): boolean {
  const had = copyConsent(name, now) !== null
  withdrawCopyConsent(name)
  return had
}

export function recordCopy(name: string, record: CopyRecord): void {
  const dir = dirOf(name)
  const before = readSandboxFileIfAny(dir, LOG, 1024 * 1024) ?? ''
  writeSandboxFile(dir, LOG, `${before}${JSON.stringify(record)}\n`, WEB_READS)
  console.log(`[copy] ${name}: ${record.what ?? 'copied'} by ${record.by} (${record.via}${record.reason ? `: ${record.reason}` : ''})`)
}

/** A copy is about to be made: recorded, and the permission used up where it needs one. False: it has none, nothing is recorded. */
export function takeCopy(name: string, record: CopyRecord, mustConsent: boolean): boolean {
  if (mustConsent && !takeCopyConsent(name)) return false
  recordCopy(name, record)
  return true
}
