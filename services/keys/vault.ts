import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

/**
 * The keys on disk: one file, AES-256-GCM, and what opens it in a folder of its own (two volumes only p9m-keys has). It keeps
 * them from whoever gets a copy of the one without the other. Root on the server can read both.
 * A file that is there and does not open is never written over: what is in it may still be saved by putting its key back.
 */
export interface Vault { read(): unknown; write(value: unknown): void }

const MARK = Buffer.from('p9m-keys 1\n')
const NONCE = 12, TAG = 16, KEY = 32

export class VaultError extends Error { override name = 'VaultError' }

const readOr = (file: string): Buffer | null => {
  try { return fs.readFileSync(file) } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new VaultError(`${path.basename(file)} cannot be read (${(err as NodeJS.ErrnoException).code})`)
  }
}

/** Whole or not at all, also when the power goes */
function put(file: string, data: Buffer): void {
  const tmp = `${file}.new`
  fs.rmSync(tmp, { force: true })
  const fd = fs.openSync(tmp, 'wx', 0o600)
  try { fs.writeFileSync(fd, data); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  fs.renameSync(tmp, file)
  if (process.platform === 'win32') return
  const dir = fs.openSync(path.dirname(file), 'r')
  try { fs.fsyncSync(dir) } finally { fs.closeSync(dir) }
}

/** file: the keys; keyFile: what opens them. Throws a VaultError, which never quotes what is in either */
export function fileVault(file: string, keyFile: string): Vault {
  let key = readOr(keyFile)
  if (key && key.length !== KEY) throw new VaultError(`${path.basename(keyFile)} is not a key of this service`)
  if (!key) {
    if (readOr(file)) throw new VaultError(`${path.basename(file)} is there and ${path.basename(keyFile)}, which opens it, is not`)
    put(keyFile, randomBytes(KEY))
    key = readOr(keyFile)!
  }
  const secret = key
  return {
    read() {
      const all = readOr(file)
      if (!all) return null
      if (all.length < MARK.length + NONCE + TAG || !all.subarray(0, MARK.length).equals(MARK)) throw new VaultError(`${path.basename(file)} is not of this version`)
      const at = MARK.length, nonce = all.subarray(at, at + NONCE), tag = all.subarray(at + NONCE, at + NONCE + TAG)
      try {
        const d = createDecipheriv('aes-256-gcm', secret, nonce, { authTagLength: TAG }).setAAD(MARK).setAuthTag(tag)
        return JSON.parse(Buffer.concat([d.update(all.subarray(at + NONCE + TAG)), d.final()]).toString('utf8'))
      } catch { throw new VaultError(`${path.basename(file)} does not open: it was damaged, or ${path.basename(keyFile)} is another one's`) }
    },
    write(value) {
      const nonce = randomBytes(NONCE)
      const c = createCipheriv('aes-256-gcm', secret, nonce, { authTagLength: TAG }).setAAD(MARK)
      const body = Buffer.concat([c.update(JSON.stringify(value), 'utf8'), c.final()])
      put(file, Buffer.concat([MARK, nonce, c.getAuthTag(), body]))
    },
  }
}
