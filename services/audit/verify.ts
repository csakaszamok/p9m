import { verifyAuditDir } from '../../scripts/verify-audit.mjs'
import type { VerifyResult } from '../../scripts/verify-audit.mjs'

export type { VerifyResult }

/** Checks the hash chain of the month files in dir; the check itself lives in a script that runs without Purgatorium. */
export function verifyAudit(dir: string): VerifyResult {
  return verifyAuditDir(dir)
}
