import crypto, { type KeyObject } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import forge from 'node-forge'
import { syncFolder } from '../atomicWrite'

/**
 * The key pair the registry's tokens are signed with. The key is the executor's alone, in a volume nobody else mounts;
 * the registry gets the certificate in another one. It reads that only when it starts, so the pair stays between starts.
 */

export interface RegistryKey { privateKey: KeyObject; kid: string }
export interface KeyDirs { key: string; cert: string }

const defaultDirs = (): KeyDirs => ({ key: process.env.REGISTRY_KEY_DIR ?? '/run/p9m-registry-key', cert: process.env.REGISTRY_CERT_DIR ?? '/run/p9m-registry-cert' })
const KEY = 'registry-auth.key'
const CERT = 'registry-auth.crt'

/** A lock older than this is of a start that was cut short: making a pair takes a second or two */
const LOCK_STALE_MS = 10_000

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
function base32(buf: Buffer): string {
  let out = '', bits = 0, value = 0
  for (const byte of buf) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  return bits > 0 ? out + BASE32[(value << (5 - bits)) & 31] : out
}

/** What the registry calls the certificate's key (libtrust's key id) */
function kidOf(key: KeyObject): string {
  const der = crypto.createPublicKey(key).export({ type: 'spki', format: 'der' })
  return base32(crypto.createHash('sha256').update(der).digest().subarray(0, 30)).match(/.{4}/g)!.join(':')
}

/** The pair in these folders; null when one is missing, cannot be used, or is not the other's */
function read(dirs: KeyDirs): RegistryKey | null {
  try {
    const at = path.join(dirs.key, KEY)
    const privateKey = crypto.createPrivateKey(fs.readFileSync(at, 'utf8'))
    if (privateKey.asymmetricKeyType !== 'rsa' || !new crypto.X509Certificate(fs.readFileSync(path.join(dirs.cert, CERT))).checkPrivateKey(privateKey)) return null
    if (process.platform !== 'win32' && fs.statSync(at).mode & 0o077) fs.chmodSync(at, 0o600)
    return { privateKey, kid: kidOf(privateKey) }
  } catch { return null }
}

/** Beside its place, on the disk: only a rename is left */
function aside(file: string, text: string, mode: number): string {
  const tmp = `${file}.${process.pid}.tmp`
  fs.rmSync(tmp, { force: true })
  const fd = fs.openSync(tmp, 'wx', mode)
  try { fs.writeFileSync(fd, text); fs.fchmodSync(fd, mode); fs.fsyncSync(fd) } catch (err) { fs.rmSync(tmp, { force: true }); throw err } finally { fs.closeSync(fd) }
  return tmp
}

function make(dirs: KeyDirs): void {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
  const key = forge.pki.privateKeyFromPem(privateKey)
  const cert = forge.pki.createCertificate()
  cert.publicKey = forge.pki.setRsaPublicKey(key.n, key.e)
  cert.serialNumber = '01'
  cert.validity.notBefore = new Date()
  cert.validity.notAfter = new Date()
  cert.validity.notAfter.setFullYear(cert.validity.notBefore.getFullYear() + 10)
  const attrs = [{ name: 'commonName', value: 'p9m-registry-auth' }]
  cert.setSubject(attrs)
  cert.setIssuer(attrs)
  cert.sign(key, forge.md.sha256.create())
  const files = [[path.join(dirs.key, KEY), privateKey, 0o600], [path.join(dirs.cert, CERT), forge.pki.certificateToPem(cert), 0o644]] as const
  const written: string[] = []
  try {
    for (const [file, text, mode] of files) written.push(aside(file, text, mode))
    files.forEach(([file], i) => fs.renameSync(written[i], file))
  } finally { for (const tmp of written) fs.rmSync(tmp, { force: true }) }
  syncFolder(dirs.key)
  syncFolder(dirs.cert)
}

/** Two starts at once would each write a pair, and leave the key of one beside the certificate of the other */
function locked(dir: string, work: () => void): void {
  const lock = path.join(dir, 'lock')
  for (;;) {
    try { fs.closeSync(fs.openSync(lock, 'wx', 0o600)); break } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    }
    try { if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) { fs.rmSync(lock, { force: true }); continue } } catch { continue /* gone meanwhile */ }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
  }
  try { work() } finally { fs.rmSync(lock, { force: true }) }
}

/** The pair, made when there is none that can be used: both files new then, and the registry has to start after it */
export function ensureRegistryKey(dirs: KeyDirs = defaultDirs()): RegistryKey {
  const found = read(dirs)
  if (found) return found
  fs.mkdirSync(dirs.key, { recursive: true, mode: 0o700 })
  fs.chmodSync(dirs.key, 0o700)
  fs.mkdirSync(dirs.cert, { recursive: true })
  locked(dirs.key, () => {
    if (read(dirs)) return
    make(dirs)
    console.log("[registry-key] a new key pair for the registry's tokens. A registry that runs already takes no sign-in until: docker compose restart registry")
  })
  const made = read(dirs)
  if (!made) throw new Error(`no usable key pair in ${dirs.key} and ${dirs.cert}`)
  return made
}
