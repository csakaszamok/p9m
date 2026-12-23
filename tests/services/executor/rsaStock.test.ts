import { describe, expect, it } from 'vitest'
import forge from 'node-forge'
import { creatingDone, markCreating } from '../../../services/executor/busy'
import { fillStock, rsaKeys, stocked } from '../../../services/executor/rsaStock'
import { generateCertBundle } from '../../../services/tls'

describe('RSA keys made ahead', () => {
  it('not while a sandbox is created; one at a time, up to a few; each given out once', async () => {
    markCreating('p9m-a')
    await fillStock()
    expect(stocked()).toBe(0)
    creatingDone('p9m-a')
    await Promise.all([fillStock(), fillStock()])
    expect(stocked()).toBe(1)
    for (let i = 0; i < 8; i++) await fillStock()
    expect(stocked()).toBe(6)
    const seen = new Set<string>()
    for (let i = 0; i < 6; i++) seen.add(forge.pki.privateKeyToPem(rsaKeys(2048).privateKey))
    expect(seen.size).toBe(6)
    expect(stocked()).toBe(0)
    // None left: made now
    expect(rsaKeys(2048).privateKey.n.bitLength()).toBe(2048)
  }, 120_000)

  it('a bundle of them is as one of keys made now: its chain holds, its keys fit', async () => {
    for (let i = 0; i < 3; i++) await fillStock()
    const b = generateCertBundle('127.0.0.1', 'p9m-a', 2048, [], rsaKeys)
    expect(stocked()).toBe(0)
    const ca = forge.pki.certificateFromPem(b.caCert)
    for (const [cert, key] of [[b.serverCert, b.serverKey], [b.clientCert, b.clientKey]]) {
      const c = forge.pki.certificateFromPem(cert)
      expect(ca.verify(c)).toBe(true)
      expect((c.publicKey as forge.pki.rsa.PublicKey).n.equals(forge.pki.privateKeyFromPem(key).n)).toBe(true)
    }
    expect(b.serverKey).toContain('BEGIN RSA PRIVATE KEY')
  }, 120_000)
})
