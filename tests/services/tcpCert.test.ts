import { describe, it, expect, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import forge from 'node-forge'
import { createPrivateKey } from 'node:crypto'
import { tcpTlsCredentials } from '../../services/tcpCert'
import { certPair } from '../helpers/certPair'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-tcpcert-'))

describe('tcpTlsCredentials', () => {
  it('uses the copied-in certificate when there is one', () => {
    const certDir = tmp(), dataDir = tmp()
    const a = certPair('a.test')
    fs.writeFileSync(`${certDir}/tls.crt`, a.cert); fs.writeFileSync(`${certDir}/tls.key`, a.key)
    expect(tcpTlsCredentials({ certDir, dataDir, domain: 'lvh.me' })).toEqual({ ...a, source: 'certs' })
  })

  const ca = certPair('ca.test'), leaf = certPair('leaf.test', { cn: 'ca.test', key: ca.key })
  const locked = (type: 'pkcs8' | 'pkcs1') => createPrivateKey(leaf.key).export({ type, format: 'pem', cipher: 'aes-256-cbc', passphrase: 'x' }) as string
  it.each([
    ['a chain, its own certificate first', leaf.cert + ca.cert, leaf.key, null],
    ['a chain the wrong way round', ca.cert + leaf.cert, leaf.key, /does not belong.*first/],
    ['a key with a passphrase', leaf.cert, locked('pkcs8'), /tls\.key has a passphrase/],
    ['the same in the older form', leaf.cert, locked('pkcs1'), /tls\.key has a passphrase/],
    ["another certificate's key", leaf.cert, ca.key, /does not belong/],
    ['an empty certificate', '', leaf.key, /tls\.crt/],
    ['an empty key', leaf.cert, '', /tls\.key/],
  ])('%s', (_, cert, key, why) => {
    const certDir = tmp(), dataDir = tmp()
    fs.writeFileSync(`${certDir}/tls.crt`, cert); fs.writeFileSync(`${certDir}/tls.key`, key)
    const said = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const got = tcpTlsCredentials({ certDir, dataDir, domain: 'lvh.me' })
      expect(got.source).toBe(why ? 'generated' : 'certs')
      if (why) expect(said.mock.calls.flat().join('\n')).toMatch(why); else expect(said).not.toHaveBeenCalled()
    } finally { vi.restoreAllMocks() }
  })

  it.skipIf(process.platform === 'win32')('a certificate it may not read does not stop the start: a generated one, and the log says what to do', () => {
    const certDir = tmp(), dataDir = tmp()
    fs.writeFileSync(`${certDir}/tls.crt`, 'CERT'); fs.writeFileSync(`${certDir}/tls.key`, 'KEY')
    const real = fs.readFileSync
    vi.spyOn(fs, 'readFileSync').mockImplementation(((p: string, ...a: []) => {
      if (p === `${certDir}/tls.key`) throw Object.assign(new Error(`EACCES: permission denied, open '${p}'`), { code: 'EACCES' })
      return real(p, ...a)
    }) as typeof fs.readFileSync)
    const said = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(tcpTlsCredentials({ certDir, dataDir, domain: 'lvh.me' }).source).toBe('generated')
      expect(said.mock.calls.flat().join('\n')).toMatch(/tls\.key.*docker compose restart p9m/s)
    } finally { vi.restoreAllMocks() }
  })

  it('otherwise generates a self-signed *.<domain> once and reuses it', () => {
    const certDir = tmp(), dataDir = tmp()
    const a = tcpTlsCredentials({ certDir, dataDir, domain: 'lvh.me' })
    expect(a.source).toBe('generated')
    const sans = (forge.pki.certificateFromPem(a.cert).getExtension('subjectAltName') as { altNames: Array<{ value: string }> }).altNames.map(n => n.value)
    expect(sans).toEqual(['*.lvh.me', 'lvh.me'])
    expect(tcpTlsCredentials({ certDir, dataDir, domain: 'lvh.me' }).cert).toBe(a.cert)
  })
})
