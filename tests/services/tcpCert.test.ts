import { describe, it, expect, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import forge from 'node-forge'
import { tcpTlsCredentials } from '../../services/tcpCert'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-tcpcert-'))

describe('tcpTlsCredentials', () => {
  it('uses the copied-in certificate when there is one', () => {
    const certDir = tmp(), dataDir = tmp()
    fs.writeFileSync(`${certDir}/tls.crt`, 'CERT'); fs.writeFileSync(`${certDir}/tls.key`, 'KEY')
    expect(tcpTlsCredentials({ certDir, dataDir, domain: 'lvh.me' })).toEqual({ cert: 'CERT', key: 'KEY', source: 'certs' })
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
