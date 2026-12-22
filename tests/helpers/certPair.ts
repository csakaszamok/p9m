import { generateKeyPairSync } from 'node:crypto'
import forge from 'node-forge'

export type Signer = { cn: string; key: string }
/** A certificate and its key as PEM, signed by itself or by that signer */
export function certPair(cn: string, by?: Signer): { cert: string; key: string } {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs1', format: 'pem' } })
  const cert = forge.pki.createCertificate()
  cert.publicKey = forge.pki.publicKeyFromPem(publicKey); cert.serialNumber = '01'
  cert.validity.notBefore = new Date(); cert.validity.notAfter = new Date(Date.now() + 86400e3)
  cert.setSubject([{ name: 'commonName', value: cn }]); cert.setIssuer([{ name: 'commonName', value: by?.cn ?? cn }])
  cert.sign(forge.pki.privateKeyFromPem(by?.key ?? privateKey), forge.md.sha256.create())
  return { cert: forge.pki.certificateToPem(cert), key: privateKey }
}
