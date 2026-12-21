import crypto from 'node:crypto'
import os from 'node:os'
import path from 'node:path'

/** A fresh socket path for a test: a named pipe on Windows, else a file in the temp folder. */
export function testSocket(): string {
  const id = crypto.randomBytes(6).toString('hex')
  return process.platform === 'win32' ? `\\\\.\\pipe\\p9m-test-${id}` : path.join(os.tmpdir(), `p9m-${id}.sock`)
}
