export interface VerifyResult {
  ok: boolean
  files: number
  events: number
  first_seq: number | null
  last_seq: number | null
  last_hash: string | null
  after_prune: boolean
  broken?: { file: string; line: number; reason: 'json' | 'hash' | 'prev' | 'seq' }
  /** From the command line only, with exit 2 */
  error?: 'no such folder' | 'no month file'
}
export function canonical(value: unknown): string
export function hashOf(prev: string, withoutHash: object): string
export function verifyAuditDir(dir: string): VerifyResult
export function eachLine(file: string, onLine: (text: string) => boolean | void): void
