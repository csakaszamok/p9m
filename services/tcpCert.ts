import { appsDomain } from './domains'
import fs from 'fs'
import forge from 'node-forge'
import { pairProblem, tlsPair } from './tlsConfig'

/** The certificate the TCP gateway serves: the copied-in one, or a self-signed *.<domain> kept in data/. p9m-gateway serves it, and asks the web for it (gateway/web.ts). */
export function tcpTlsCredentials(opts: { certDir?: string; dataDir?: string; domain?: string } = {}): { key: string; cert: string; source: 'certs' | 'generated' } {
  const dataDir = opts.dataDir ?? '/app/data'
  const domain = (opts.domain ?? appsDomain()).toLowerCase()
  try {
    const pair = tlsPair(opts.certDir)
    const problem = pair && pairProblem(pair)
    if (pair && !problem) return { ...pair, source: 'certs' }
    if (problem) console.error(`[tcp] ${problem}: the sandboxes' TCP and SSH addresses use a self-signed one. Put both files right, then docker compose up -d and docker compose restart p9m`)
  } catch (err) {
    // The web does not start with one it cannot read (server.ts): this one was put there since
    console.error(`[tcp] certs/ has a certificate the web service cannot read (${err instanceof Error ? err.message : err}): the sandboxes' TCP and SSH addresses use a self-signed one. Make it readable, then docker compose restart p9m`)
  }
  const certPath = `${dataDir}/tcp-tls.crt`, keyPath = `${dataDir}/tcp-tls.key`
  if (!fs.existsSync(certPath) || !fs.existsSync(keyPath)) {
    const keys = forge.pki.rsa.generateKeyPair(2048)
    const cert = forge.pki.createCertificate()
    cert.publicKey = keys.publicKey
    cert.serialNumber = Date.now().toString(16)
    cert.validity.notBefore = new Date()
    cert.validity.notAfter = new Date(Date.now() + 10 * 365 * 86400e3)
    const subject = [{ name: 'commonName', value: `*.${domain}` }]
    cert.setSubject(subject); cert.setIssuer(subject)
    cert.setExtensions([{ name: 'subjectAltName', altNames: [{ type: 2, value: `*.${domain}` }, { type: 2, value: domain }] }])
    cert.sign(keys.privateKey, forge.md.sha256.create())
    fs.mkdirSync(dataDir, { recursive: true })
    fs.writeFileSync(certPath, forge.pki.certificateToPem(cert))
    fs.writeFileSync(keyPath, forge.pki.privateKeyToPem(keys.privateKey), { mode: 0o600 })
  }
  return { cert: fs.readFileSync(certPath, 'utf8'), key: fs.readFileSync(keyPath, 'utf8'), source: 'generated' }
}
