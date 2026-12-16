import fs from 'fs'
import os from 'os'
import path from 'path'
import { createAuditWriter } from '../../services/audit/writer'
import type { AuditEvent } from '../../services/audit/event'
import { setAuditWriterForTests } from '../../services/audit/index'

/** A fresh audit log in a temp directory, what recordEvent writes to until close(). */
export function tempAuditLog() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-audit-'))
  const writer = createAuditWriter({ dir })
  setAuditWriterForTests(writer)
  const text = async (): Promise<string> => {
    await writer.idle()
    return fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')).map(f => fs.readFileSync(path.join(dir, f), 'utf8')).join('')
  }
  return {
    text,
    events: async (): Promise<AuditEvent[]> => (await text()).split('\n').filter(Boolean).map(l => JSON.parse(l) as AuditEvent),
    close: () => { setAuditWriterForTests(null); fs.rmSync(dir, { recursive: true, force: true }) },
  }
}
