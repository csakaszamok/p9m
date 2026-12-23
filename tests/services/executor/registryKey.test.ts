import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { build } from 'vite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ensureRegistryKey, keptKey } from '../../../services/executor/registryKey'
import { ROOT } from '../../helpers/importGraph'

let top: string, dirs: { key: string; cert: string }, KEY: string, CERT: string
const said: string[] = []
beforeEach(() => {
  top = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-registry-key-'))
  dirs = { key: path.join(top, 'key'), cert: path.join(top, 'cert') }
  KEY = path.join(dirs.key, 'registry-auth.key'); CERT = path.join(dirs.cert, 'registry-auth.crt')
  said.length = 0
  vi.spyOn(console, 'log').mockImplementation(s => { said.push(String(s)) })
})
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(top, { recursive: true, force: true }) })

const files = () => [fs.readFileSync(KEY, 'utf8'), fs.readFileSync(CERT, 'utf8')]
const fits = () => new crypto.X509Certificate(fs.readFileSync(CERT)).checkPrivateKey(crypto.createPrivateKey(fs.readFileSync(KEY)))
/** Nothing but the pair is left: no lock, no temporary file */
const names = () => [...fs.readdirSync(dirs.key), ...fs.readdirSync(dirs.cert)]
/** The name the registry gives the certificate's key: libtrust's, from its public half alone */
function kidOfCert(): string {
  const der = new crypto.X509Certificate(fs.readFileSync(CERT)).publicKey.export({ type: 'spki', format: 'der' })
  const bits = [...crypto.createHash('sha256').update(der).digest().subarray(0, 30)].map(b => b.toString(2).padStart(8, '0')).join('')
  return bits.match(/.{5}/g)!.map(b => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[parseInt(b, 2)]).join('').match(/.{4}/g)!.join(':')
}

describe("the registry's key pair", () => {
  it('is made once and kept; the key is for the executor alone', () => {
    const first = ensureRegistryKey(dirs)
    const was = files()
    expect(fits()).toBe(true)
    expect(first.kid).toBe(kidOfCert())
    expect(first.kid).toMatch(/^([A-Z2-7]{4}:){11}[A-Z2-7]{4}$/)
    expect(names()).toEqual(['registry-auth.key', 'registry-auth.crt'])
    if (process.platform !== 'win32') {
      expect([KEY, dirs.key].map(f => fs.statSync(f).mode & 0o777)).toEqual([0o600, 0o700])
      // The registry is another container's root, with no more than others may
      expect(fs.statSync(CERT).mode & 0o777).toBe(0o644)
    }
    expect(ensureRegistryKey(dirs).kid).toBe(first.kid)
    expect(files()).toEqual(was)
    expect(said).toHaveLength(1)
  })

  it.each<[string, () => void]>([
    ['no certificate', () => fs.rmSync(CERT)],
    ['no key', () => fs.rmSync(KEY)],
    ["another key's certificate", () => { const o = { key: path.join(top, 'k2'), cert: path.join(top, 'c2') }; ensureRegistryKey(o); fs.copyFileSync(path.join(o.cert, 'registry-auth.crt'), CERT) }],
    ['a key cut short', () => fs.truncateSync(KEY, 100)],
    ['an empty certificate', () => fs.truncateSync(CERT, 0)],
    ['a key of another kind', () => fs.writeFileSync(KEY, crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }))],
  ])('%s: both are new', (_, harm) => {
    const { kid } = ensureRegistryKey(dirs)
    const [key, cert] = files()
    harm()
    const now = ensureRegistryKey(dirs)
    expect(now.kid).not.toBe(kid)
    expect(files()[0]).not.toBe(key)
    expect(files()[1]).not.toBe(cert)
    expect([fits(), now.kid]).toEqual([true, kidOfCert()])
    expect(names()).toHaveLength(2)
  })

  it('one that cannot be written leaves what was there, and no half of it', () => {
    ensureRegistryKey(dirs)
    fs.rmSync(CERT)
    const key = fs.readFileSync(KEY, 'utf8')
    vi.spyOn(fs, 'fsyncSync').mockImplementation(() => { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }) })
    expect(() => ensureRegistryKey(dirs)).toThrow('ENOSPC')
    vi.mocked(fs.fsyncSync).mockRestore()
    expect(fs.readFileSync(KEY, 'utf8')).toBe(key)
    expect(names()).toEqual(['registry-auth.key'])
  })

  it('a lock left by a start that was cut short is not waited for', () => {
    fs.mkdirSync(dirs.key, { recursive: true })
    fs.writeFileSync(path.join(dirs.key, 'lock'), '')
    const old = new Date(Date.now() - 60_000)
    fs.utimesSync(path.join(dirs.key, 'lock'), old, old)
    ensureRegistryKey(dirs)
    expect(fits()).toBe(true)
  })

  it('a lock from the future (the clock was set back) is not waited for either', () => {
    fs.mkdirSync(dirs.key, { recursive: true })
    fs.writeFileSync(path.join(dirs.key, 'lock'), '')
    const later = new Date(Date.now() + 3600_000)
    fs.utimesSync(path.join(dirs.key, 'lock'), later, later)
    vi.spyOn(Atomics, 'wait').mockImplementation(() => { throw new Error('it waits') })
    ensureRegistryKey(dirs)
    expect(fits()).toBe(true)
  })

  it.each([['EACCES', () => KEY], ['EIO', () => CERT], ['EMFILE', () => KEY]] as const)('%s while reading: an error, and the pair stays', (code, file) => {
    ensureRegistryKey(dirs)
    const was = files(), read = fs.readFileSync
    vi.spyOn(fs, 'readFileSync').mockImplementation(((p: string, o: never) => {
      if (p === file()) throw Object.assign(new Error(code), { code })
      return read(p, o)
    }) as typeof fs.readFileSync)
    expect(() => ensureRegistryKey(dirs)).toThrow(code)
    vi.mocked(fs.readFileSync).mockRestore()
    expect(files()).toEqual(was)
    expect(names()).toHaveLength(2)
  })

  it('after a failure it is not tried again for 30 s: each try makes a key, and holds up everything else', () => {
    let ms = 0
    const pair = { kid: 'k' } as ReturnType<typeof ensureRegistryKey>
    const make = vi.fn(() => pair).mockImplementationOnce(() => { throw new Error('ENOSPC') })
    const kept = keptKey(make, () => ms)
    expect(kept).toThrow('ENOSPC')
    ms = 29_999
    expect(kept).toThrow('ENOSPC')
    expect(make).toHaveBeenCalledTimes(1)
    ms = 30_000
    expect([kept(), kept()]).toEqual([pair, pair])
    expect(make).toHaveBeenCalledTimes(2)
  })

  it('starts at once leave one whole pair, and all have it', { timeout: 60_000 }, async () => {
    // Processes of their own: in one, each is done before the next begins
    await build({ root: ROOT, configFile: false, logLevel: 'silent', ssr: { noExternal: true }, build: { ssr: 'services/executor/registryKey.ts', outDir: path.join(top, 'js'), rollupOptions: { output: { entryFileNames: 'key.mjs' } } } })
    const code = `import { ensureRegistryKey } from ${JSON.stringify(pathToFileURL(path.join(top, 'js/key.mjs')).href)}; console.log('KID ' + ensureRegistryKey(${JSON.stringify(dirs)}).kid)`
    const run = () => promisify(execFile)(process.execPath, ['--input-type=module', '-e', code])
    const kids = (await Promise.all([run(), run(), run(), run()])).map(r => /^KID (.*)$/m.exec(r.stdout)?.[1])
    expect(new Set(kids)).toEqual(new Set([kidOfCert()]))
    expect(fits()).toBe(true)
    expect(names()).toHaveLength(2)
  })
})
