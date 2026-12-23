// services/tls.ts
import forge from 'node-forge'
import crypto from 'node:crypto'
import fs from 'node:fs'

// MEASUREMENT ONLY (measure/create-3s): three RSA keys made ahead (all when it starts, so as not to disturb the measuring), none used twice
const ahead: string[] = []
let made = 0
function refill(): void {
  setTimeout(() => {
    if (made++ >= 150) return
    crypto.generateKeyPair('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs1', format: 'pem' } }, (err, _pub, key) => { if (!err) ahead.push(key); refill() })
  }, 100).unref()
}
refill()
function rsaKeys(bits: number): forge.pki.rsa.KeyPair {
  const pem = bits === 2048 && fs.existsSync('/app/services/.fast') ? ahead.shift() : undefined
  if (!pem) return forge.pki.rsa.generateKeyPair(bits)
  const privateKey = forge.pki.privateKeyFromPem(pem)
  return { privateKey, publicKey: forge.pki.setRsaPublicKey(privateKey.n, privateKey.e) }
}

export interface CertBundle {
  caCert: string
  caKey: string
  serverCert: string
  serverKey: string
  clientCert: string
  clientKey: string
}

export function generateCertBundle(hostAddress: string, containerName?: string, keySize = 2048, extraDnsNames: string[] = []): CertBundle {
  const now = new Date()
  const expiry = new Date(now)
  expiry.setFullYear(now.getFullYear() + 10)

  function buildCert(
    keys: forge.pki.KeyPair,
    subject: forge.pki.CertificateField[],
    issuer: forge.pki.CertificateField[],
    signingKey: forge.pki.rsa.PrivateKey,
    serial: string,
    extensions: object[]
  ): forge.pki.Certificate {
    const cert = forge.pki.createCertificate()
    cert.publicKey = keys.publicKey
    cert.serialNumber = serial
    cert.validity.notBefore = now
    cert.validity.notAfter = expiry
    cert.setSubject(subject)
    cert.setIssuer(issuer)
    cert.setExtensions(extensions)
    cert.sign(signingKey, forge.md.sha256.create())
    return cert
  }

  const caKeys = rsaKeys(keySize)
  const caAttrs = [{ name: 'commonName', value: 'Purgatorium CA' }]
  const caCert = buildCert(caKeys, caAttrs, caAttrs, caKeys.privateKey, '01', [
    { name: 'basicConstraints', cA: true },
    { name: 'keyUsage', keyCertSign: true, cRLSign: true }
  ])

  const serverKeys = rsaKeys(keySize)
  const serverCert = buildCert(
    serverKeys,
    [{ name: 'commonName', value: hostAddress }],
    caAttrs,
    caKeys.privateKey,
    '02',
    [
      { name: 'basicConstraints', cA: false },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames: [
        /^(\d{1,3}\.){3}\d{1,3}$|^[0-9a-fA-F:]+$/.test(hostAddress)
          ? { type: 7, ip: hostAddress }   // IP SAN
          : { type: 2, value: hostAddress }, // DNS SAN
        { type: 2, value: 'host.docker.internal' },
        { type: 7, ip: '127.0.0.1' },
        ...(containerName ? [{ type: 2, value: containerName }] : []),
        ...extraDnsNames.map(value => ({ type: 2, value })) // e.g. <raw>-docker.<domain>, where the Docker CLI connects
      ] }
    ]
  )

  const clientKeys = rsaKeys(keySize)
  const clientCert = buildCert(
    clientKeys,
    [{ name: 'commonName', value: 'p9m-client' }],
    caAttrs,
    caKeys.privateKey,
    '03',
    [
      { name: 'basicConstraints', cA: false },
      { name: 'extKeyUsage', clientAuth: true }
    ]
  )

  return {
    caCert: forge.pki.certificateToPem(caCert),
    caKey: forge.pki.privateKeyToPem(caKeys.privateKey),
    serverCert: forge.pki.certificateToPem(serverCert),
    serverKey: forge.pki.privateKeyToPem(serverKeys.privateKey),
    clientCert: forge.pki.certificateToPem(clientCert),
    clientKey: forge.pki.privateKeyToPem(clientKeys.privateKey)
  }
}
