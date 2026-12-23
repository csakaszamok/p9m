import fs from 'fs'
import path from 'path'
import { CONSENT, CONSENT_HOURS, copyConsent, dirOf, LOG, type CopyConsent, type CopyRecord } from '../copyConsent'
import { isAdminOwner } from '../allowlist'
import { ownerOfSandbox } from '../sandboxPaths'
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

/**
 * The admin is about to make a copy: recorded, with what allows it. An admin's own sandbox needs nothing (as in
 * backup/claim.ts), another's its owner's permission, which is used up, or a reason to go without. Null: it has none of
 * these, and nothing is recorded.
 */
export function takeCopy(name: string, by: string, { reason, what }: { reason?: string; what?: string }): CopyRecord['via'] | null {
  const owner = ownerOfSandbox(name)
  const via = reason !== undefined ? 'no_consent' : owner !== null && isAdminOwner(owner) ? 'own' : 'consent'
  if (via === 'consent' && !takeCopyConsent(name)) return null
  recordCopy(name, { at: new Date().toISOString(), by, via, ...(reason !== undefined ? { reason } : {}), ...(what !== undefined ? { what } : {}) })
  return via
}
