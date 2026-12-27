import { generateKeyPair, randomBytes, randomInt, X509Certificate } from 'node:crypto'
import fs from 'node:fs'
import { promisify } from 'node:util'
import forge from 'node-forge'
import { writeFileDurable } from '../atomicWrite'
import { loginFile } from '../dataPaths'
import { publicUrl } from '../publicUrl'

/**
 * Client certificates: each lets one device of one user in. data/login/certificates.json holds the CA that signs them,
 * made with the first one, its private key, and the list of what was made: never a certificate's own key. A certificate
 * counts only while the list has it, so a record that is lost, or dropped, closes and never opens. With required on, a
 * session and a sign-in count only together with one of its user (core.ts).
 */

export interface CertificateInfo { id: string; owner: string; name: string; created_at: string; expires_at: string; revoked_at: string | null }
/** file: a PKCS #12 file (.p12) in base64, with the key in it. Neither it nor its password is kept */
export interface MadeCertificate { info: CertificateInfo; file: string; password: string }

interface Store { ca: { cert: string; key: string } | null; certificates: CertificateInfo[]; required: boolean }

/** A user's certificates that count, at most; and how many of their revoked ones the list shows */
export const MAX_CERTIFICATES = 20
const REVOKED_SHOWN = 20
const CA_YEARS = 10
/** A device whose clock is a little behind takes a new one all the same */
const EARLY_MS = 5 * 60_000

const file = (env: NodeJS.ProcessEnv) => loginFile('certificates.json', env)

const isInfo = (v: unknown): v is CertificateInfo => {
  const r = (v ?? {}) as Record<string, unknown>
  const date = (d: unknown) => typeof d === 'string' && Number.isFinite(Date.parse(d))
  return typeof r.id === 'string' && typeof r.owner === 'string' && typeof r.name === 'string' && date(r.created_at) && date(r.expires_at)
    && (r.revoked_at === null || date(r.revoked_at))
}

/** No file: none was made. One that is there and unreadable throws: written anew, it would lose the CA of every device */
function load(env: NodeJS.ProcessEnv): Store {
  const f = file(env)
  const broken = (why: string) => new Error(`${f} cannot be read (${why}). It holds the client certificates, so p9m-login does not go on without it: put it right, or delete it (every device then needs a new certificate)`)
  let text: string
  try { text = fs.readFileSync(f, 'utf8') } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return { ca: null, certificates: [], required: false }
    throw broken(code ?? 'error')
  }
  let v: unknown
  // JSON.parse's own error quotes the text, and a key is in it
  try { v = JSON.parse(text) } catch { throw broken('not JSON') }
  // A file of 0.29.0-preview's first builds has no required
  const { ca, certificates, required = false } = (v ?? {}) as Partial<Store>
  if (!ca || typeof ca.cert !== 'string' || typeof ca.key !== 'string' || !Array.isArray(certificates) || !certificates.every(isInfo) || typeof required !== 'boolean') throw broken('not of its form')
  return { ca, certificates, required }
}

const save = (s: Store, env: NodeJS.ProcessEnv) => writeFileDurable(file(env), JSON.stringify(s, null, 2))

/** Throws when certificates.json is there and unreadable (at the start) */
export function checkCertificates(env: NodeJS.ProcessEnv = process.env): void { load(env) }

const counts = (r: CertificateInfo, now: Date) => r.revoked_at === null && Date.parse(r.expires_at) > now.getTime()

const yearsAfter = (d: Date, years: number) => { const r = new Date(d); r.setUTCFullYear(r.getUTCFullYear() + years); return r }

// Node's, not forge's: that one is slow, and holds up every other call
const makeKeys = promisify(generateKeyPair)
async function newKeys(bits: number): Promise<{ publicKey: forge.pki.rsa.PublicKey; privateKey: forge.pki.rsa.PrivateKey }> {
  const pem = await makeKeys('rsa', { modulusLength: bits, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs1', format: 'pem' } })
  return { publicKey: forge.pki.publicKeyFromPem(pem.publicKey), privateKey: forge.pki.privateKeyFromPem(pem.privateKey) }
}

/** 16 bytes; the first neither 0 nor over 0x7f, so that every program writes it in the same 32 characters */
function newSerial(): string {
  const b = randomBytes(16)
  b[0] = (b[0] & 0x3f) | 0x40
  return b.toString('hex')
}

/** A name in a certificate has 64 characters at most. It is for people: who a certificate is for is in the list */
const nameField = (name: string, value: string) => ({ name, value: [...value].slice(0, 64).join(''), valueTagClass: forge.asn1.Type.UTF8 as unknown as forge.asn1.Class })

function newCertificate(o: { serial: string; publicKey: forge.pki.rsa.PublicKey; from: Date; to: Date }): forge.pki.Certificate {
  const cert = forge.pki.createCertificate()
  cert.serialNumber = o.serial
  cert.publicKey = o.publicKey
  cert.validity.notBefore = o.from
  cert.validity.notAfter = o.to
  return cert
}

/** Its name is this server's alone: a browser offers a certificate by its CA's name, and one of another CA would end the connection */
async function newCa(now: Date, env: NodeJS.ProcessEnv): Promise<NonNullable<Store['ca']>> {
  const keys = await newKeys(3072)
  const ca = newCertificate({ serial: newSerial(), publicKey: keys.publicKey, from: new Date(now.getTime() - EARLY_MS), to: yearsAfter(now, CA_YEARS) })
  const name = [nameField('commonName', `Purgatorium ${new URL(publicUrl(env)).hostname.slice(0, 40)} ${randomBytes(4).toString('hex')}`)]
  ca.setSubject(name)
  ca.setIssuer(name)
  ca.setExtensions([
    { name: 'basicConstraints', cA: true, pathLenConstraint: 0, critical: true },
    { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true },
    { name: 'subjectKeyIdentifier' },
  ])
  ca.sign(keys.privateKey, forge.md.sha256.create())
  return { cert: forge.pki.certificateToPem(ca), key: forge.pki.privateKeyToPem(keys.privateKey) }
}

/** Typed on a phone: no letter or digit that looks like another. 16 of 31: 79 bits */
const LETTERS = 'abcdefghjkmnpqrstuvwxyz23456789'
const newPassword = () => Array.from({ length: 4 }, () => Array.from({ length: 4 }, () => LETTERS[randomInt(LETTERS.length)]).join('')).join('-')

export function listCertificates(owner: string | undefined, env: NodeJS.ProcessEnv = process.env): CertificateInfo[] {
  return load(env).certificates.filter(r => owner === undefined || r.owner === owner)
}

/** One at a time (the caller's to see to), so that two never make a CA each */
export async function makeCertificate(owner: string, name: string, now = new Date(), env: NodeJS.ProcessEnv = process.env): Promise<MadeCertificate | { error: string; status: 409 }> {
  const s = load(env)
  if (s.certificates.filter(r => r.owner === owner && counts(r, now)).length >= MAX_CERTIFICATES) return { error: `at most ${MAX_CERTIFICATES} certificates per user: revoke one first`, status: 409 }
  const [keys, ca] = await Promise.all([newKeys(2048), s.ca ?? newCa(now, env)])
  const caCert = forge.pki.certificateFromPem(ca.cert)
  // Never past its CA's end: a browser would take it, and the server not
  const to = new Date(Math.min(yearsAfter(now, 1).getTime(), caCert.validity.notAfter.getTime()))
  const cert = newCertificate({ serial: newSerial(), publicKey: keys.publicKey, from: new Date(now.getTime() - EARLY_MS), to })
  cert.setSubject([nameField('commonName', owner), nameField('organizationalUnitName', name)])
  cert.setIssuer(caCert.subject.attributes)
  cert.setExtensions([
    { name: 'basicConstraints', cA: false, critical: true },
    { name: 'keyUsage', digitalSignature: true, critical: true },
    { name: 'extKeyUsage', clientAuth: true },
    { name: 'subjectKeyIdentifier' },
    { name: 'authorityKeyIdentifier', keyIdentifier: caCert.generateSubjectKeyIdentifier().getBytes() },
  ])
  cert.sign(forge.pki.privateKeyFromPem(ca.key), forge.md.sha256.create())
  const password = newPassword()
  // 3DES: iPhones, Macs and older Windows open no newer kind; the password is what protects the file. Without the CA:
  // Windows would ask to trust it for every website
  const p12 = forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert], password, { algorithm: '3des', friendlyName: `Purgatorium: ${name}` })
  const info: CertificateInfo = { id: cert.serialNumber, owner, name, created_at: now.toISOString(), expires_at: to.toISOString(), revoked_at: null }
  // Read anew: one may have been revoked, or the switch turned, while the keys were made
  const fresh = load(env)
  save({ ...fresh, ca, certificates: [...fresh.certificates, info] }, env)
  return { info, file: Buffer.from(forge.asn1.toDer(p12).getBytes(), 'binary').toString('base64'), password }
}

/** owner: only one of theirs. null: there is none. One revoked before stays as it was */
export function revokeCertificate(id: string, owner: string | undefined, now = new Date(), env: NodeJS.ProcessEnv = process.env): CertificateInfo | null {
  const s = load(env)
  const r = s.certificates.find(c => c.id === id && (owner === undefined || c.owner === owner))
  if (!r) return null
  if (r.revoked_at === null) {
    r.revoked_at = now.toISOString()
    // The list has an end. A dropped one counts as little as a revoked one
    const old = new Set(s.certificates.filter(c => c.owner === r.owner && c.revoked_at !== null)
      .sort((a, b) => Date.parse(b.revoked_at!) - Date.parse(a.revoked_at!)).slice(REVOKED_SHOWN))
    save({ ...s, certificates: s.certificates.filter(c => !old.has(c)) }, env)
  }
  return r
}

/** What the web needs to ask for one, and to say what it asks for */
export function certificateSettings(env: NodeJS.ProcessEnv = process.env): { required: boolean; ca: string | null } {
  const s = load(env)
  return { required: s.required, ca: s.ca?.cert ?? null }
}

/**
 * The certificate a browser showed, as Traefik passes it on (base64 of its DER; more than one: a comma between, its own
 * first), when it counts: of our CA, in the list, not revoked, in its dates. Traefik has only seen that the browser has
 * its key. Else null, whatever was sent.
 */
export function shownCertificate(sent: string | undefined, now = new Date(), env: NodeJS.ProcessEnv = process.env): CertificateInfo | null {
  if (!sent) return null
  const s = load(env)
  if (!s.ca) return null
  let id: string
  try {
    const cert = new X509Certificate(Buffer.from(sent.split(',')[0], 'base64'))
    if (!cert.verify(new X509Certificate(s.ca.cert).publicKey)) return null
    id = cert.serialNumber.toLowerCase()
  } catch { return null }
  const r = s.certificates.find(c => c.id === id)
  return r && counts(r, now) ? r : null
}

/** The switch */
export function requireCertificates(on: boolean, env: NodeJS.ProcessEnv = process.env): void {
  const s = load(env)
  // Without a file nothing was asked for either
  if (s.required !== on) save({ ...s, required: on }, env)
}
