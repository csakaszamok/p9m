import { createHash, generateKeyPair, randomBytes, randomInt, X509Certificate, type KeyObject } from 'node:crypto'
import fs from 'node:fs'
import { promisify } from 'node:util'
import forge from 'node-forge'
import { writeFileDurable } from '../atomicWrite'
import { loginFile } from '../dataPaths'
import { SANDBOX_NAME } from '../sandboxPaths'
import { publicUrl } from '../publicUrl'

/**
 * Client certificates: each lets one device of one user in. data/login/certificates.json holds the CA that signs them,
 * made with the first one, its private key, and the list of what was made: never a certificate's own key. A certificate
 * counts only while the list has it, so a record that is lost, or dropped, closes and never opens. With required on, a
 * session and a sign-in count only together with one of its user (core.ts). One with a sandbox opens that sandbox's apps
 * and nothing else: shownCertificate never gives it, so that whatever asks for a user's certificate does not take it.
 * One for a program in that sandbox counts beside a credential of that same sandbox too: a token limited to it, and in
 * the registry its password (programCertificate, services/appAccess/decide.ts).
 */

/** What one is for. sandbox: that one alone; null: whatever its owner may do. program: not only that sandbox's apps, its token and its registry password count with it too */
export interface CertificateScope { sandbox: string | null; program: boolean }
export interface CertificateInfo extends CertificateScope { id: string; owner: string; name: string; created_at: string; expires_at: string; revoked_at: string | null }
/** file: a PKCS #12 file (.p12) in base64, with the key in it. Neither it nor its password is kept */
export interface MadeCertificate { info: CertificateInfo; file: string; password: string; pem: string }

/** A link that gives one certificate, to whoever opens it first. The code in it is kept as its hash: shown once, as a certificate is */
export interface InvitationInfo extends CertificateScope { id: string; owner: string; name: string; created_at: string; expires_at: string }
type Invitation = InvitationInfo & { hash: string }

interface Store { ca: { cert: string; key: string } | null; certificates: CertificateInfo[]; required: boolean; invitations: Invitation[] }

/** A user's certificates that count, at most; and how many of their revoked ones the list shows */
export const MAX_CERTIFICATES = 20
const REVOKED_SHOWN = 20
export const INVITATION_MS = 24 * 3600_000
const CA_YEARS = 10
/** A device whose clock is a little behind takes a new one all the same */
const EARLY_MS = 5 * 60_000

const file = (env: NodeJS.ProcessEnv) => loginFile('certificates.json', env)

const isDate = (d: unknown) => typeof d === 'string' && Number.isFinite(Date.parse(d))
const isFor = (r: Record<string, unknown>) => typeof r.id === 'string' && typeof r.owner === 'string' && typeof r.name === 'string' && isDate(r.created_at) && isDate(r.expires_at) && (r.sandbox === undefined || r.sandbox === null || (typeof r.sandbox === 'string' && SANDBOX_NAME.test(r.sandbox)))
  // One for a program in no sandbox is not of ours
  && (r.program === undefined || r.program === false || (r.program === true && typeof r.sandbox === 'string'))
const isInfo = (v: unknown): v is CertificateInfo => {
  const r = (v ?? {}) as Record<string, unknown>
  return isFor(r) && (r.revoked_at === null || isDate(r.revoked_at))
}
const isInvitation = (v: unknown): v is Invitation => {
  const r = (v ?? {}) as Record<string, unknown>
  return isFor(r) && typeof r.hash === 'string'
}

/** No file: none was made. One that is there and unreadable throws: written anew, it would lose the CA of every device */
function load(env: NodeJS.ProcessEnv): Store {
  const f = file(env)
  const broken = (why: string) => new Error(`${f} cannot be read (${why}). It holds the client certificates, so p9m-login does not go on without it: put it right, or delete it (every device then needs a new certificate)`)
  let text: string
  try { text = fs.readFileSync(f, 'utf8') } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return { ca: null, certificates: [], required: false, invitations: [] }
    throw broken(code ?? 'error')
  }
  let v: unknown
  // JSON.parse's own error quotes the text, and a key is in it
  try { v = JSON.parse(text) } catch { throw broken('not JSON') }
  // A file of 0.29.0-preview's first builds has no required, and no invitations
  const { ca, certificates, required = false, invitations = [] } = (v ?? {}) as Partial<Store>
  if (!ca || typeof ca.cert !== 'string' || typeof ca.key !== 'string' || !Array.isArray(certificates) || !certificates.every(isInfo) || typeof required !== 'boolean'
    || !Array.isArray(invitations) || !invitations.every(isInvitation)) throw broken('not of its form')
  // Nor whose apps one is for: they are for everything. Those of 0.29.5-preview and older are for no program
  const whole = <T extends object>(r: T): T => ({ sandbox: null, program: false, ...r })
  return { ca, certificates: certificates.map(whole), required, invitations: invitations.map(whole) }
}

function save(s: Store, env: NodeJS.ProcessEnv): void {
  // Before it is written: also when that fails halfway, the next look reads what is there
  known.delete(file(env))
  writeFileDurable(file(env), JSON.stringify(s, null, 2))
}

/** Throws when certificates.json is there and unreadable (at the start) */
export function checkCertificates(env: NodeJS.ProcessEnv = process.env): void { load(env) }

/** What every request asks for. The CA's private key is not in it: that is read from the file when something is signed */
interface Known { ca: { cert: string; publicKey: KeyObject | null } | null; byId: ReadonlyMap<string, Readonly<CertificateInfo>>; required: boolean; invitations: ReadonlyArray<Readonly<Invitation>> }
const known = new Map<string, { version: string; is: Known }>()

/** Another one after every write, whoever wrote: a file is put in place of the old one, never written over */
function versionOf(f: string): string | null {
  const st = fs.statSync(f, { bigint: true, throwIfNoEntry: false })
  return st ? `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}` : null
}

/** null: that is no certificate, and none is of it */
function publicKeyOf(cert: string): KeyObject | null {
  try { return new X509Certificate(cert).publicKey } catch { return null }
}

/** The file as it is now, read again only when it is another one than last time. To change it, load it */
function look(env: NodeJS.ProcessEnv): Known {
  const f = file(env)
  // Before it is read: one put there meanwhile is read at the next look
  const version = versionOf(f)
  const had = known.get(f)
  if (had && had.version === version) return had.is
  // Of a file that cannot be read nothing older counts on
  known.delete(f)
  const s = load(env)
  // Twice in a list put together by hand: the first, which is the one a revocation finds
  const byId = new Map<string, Readonly<CertificateInfo>>()
  for (const c of s.certificates) if (!byId.has(c.id)) byId.set(c.id, Object.freeze(c))
  const is: Known = {
    ca: s.ca && { cert: s.ca.cert, publicKey: publicKeyOf(s.ca.cert) },
    byId, required: s.required, invitations: s.invitations.map(i => Object.freeze(i)),
  }
  if (version !== null) known.set(f, { version, is })
  return is
}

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
  return [...look(env).byId.values()].filter(r => owner === undefined || r.owner === owner)
}

const tooMany = { error: `at most ${MAX_CERTIFICATES} certificates per user: revoke one first`, status: 409 } as const
const counted = (s: Store, owner: string, now: Date) => s.certificates.filter(r => r.owner === owner && counts(r, now)).length

/**
 * One at a time (the caller's to see to), so that two never make a CA each. invitation: the one it is made for, which is
 * used up in the same write; null when that is gone meanwhile.
 */
export async function makeCertificate(owner: string, name: string, scope: CertificateScope, now: Date, env: NodeJS.ProcessEnv, invitation: string): Promise<MadeCertificate | { error: string; status: 409 } | null>
export async function makeCertificate(owner: string, name: string, scope: CertificateScope, now?: Date, env?: NodeJS.ProcessEnv): Promise<MadeCertificate | { error: string; status: 409 }>
export async function makeCertificate(owner: string, name: string, scope: CertificateScope, now = new Date(), env: NodeJS.ProcessEnv = process.env, invitation?: string): Promise<MadeCertificate | { error: string; status: 409 } | null> {
  const s = load(env)
  if (counted(s, owner, now) >= MAX_CERTIFICATES) return tooMany
  const [keys, ca] = await Promise.all([newKeys(2048), s.ca ?? newCa(now, env)])
  const caCert = forge.pki.certificateFromPem(ca.cert)
  // Never past its CA's end: a browser would take it, and the server not
  const to = new Date(Math.min(yearsAfter(now, 1).getTime(), caCert.validity.notAfter.getTime()))
  const cert = newCertificate({ serial: newSerial(), publicKey: keys.publicKey, from: new Date(now.getTime() - EARLY_MS), to })
  // What a browser shows to choose from
  cert.setSubject([nameField('commonName', scope.sandbox ?? owner), nameField('organizationalUnitName', name)])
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
  // Of a file of its own: programs (curl, Docker, Node) read no .p12, and most ask for no password
  const pem = forge.pki.certificateToPem(cert).replace(/\r/g, '') + forge.pki.privateKeyInfoToPem(forge.pki.wrapRsaPrivateKey(forge.pki.privateKeyToAsn1(keys.privateKey))).replace(/\r/g, '')
  // 3DES: iPhones, Macs and older Windows open no newer kind; the password is what protects the file. Without the CA:
  // Windows would ask to trust it for every website
  const p12 = forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert], password, { algorithm: '3des', friendlyName: `Purgatorium: ${name}` })
  const info: CertificateInfo = { id: cert.serialNumber, owner, name, ...scope, created_at: now.toISOString(), expires_at: to.toISOString(), revoked_at: null }
  // Read anew: one may have been revoked, or the switch turned, while the keys were made
  const fresh = load(env)
  if (invitation !== undefined && !fresh.invitations.some(i => i.id === invitation)) return null
  save({ ...fresh, ca, certificates: [...fresh.certificates, info], invitations: fresh.invitations.filter(i => i.id !== invitation) }, env)
  return { info, file: Buffer.from(forge.asn1.toDer(p12).getBytes(), 'binary').toString('base64'), password, pem }
}

/** owner: only one of theirs. null: there is none. One revoked before stays as it was */
export function revokeCertificate(id: string, owner: string | undefined, now = new Date(), env: NodeJS.ProcessEnv = process.env): CertificateInfo | null {
  const s = load(env)
  const r = s.certificates.find(c => c.id === id && (owner === undefined || c.owner === owner))
  if (!r) return null
  if (r.revoked_at === null) {
    r.revoked_at = now.toISOString()
    save({ ...s, certificates: withoutOldest(s.certificates, r.owner) }, env)
  }
  return r
}

/** A user's list of revoked ones has an end. A dropped one counts as little as a revoked one */
function withoutOldest(all: CertificateInfo[], owner: string): CertificateInfo[] {
  const old = new Set(all.filter(c => c.owner === owner && c.revoked_at !== null)
    .sort((a, b) => Date.parse(b.revoked_at!) - Date.parse(a.revoked_at!)).slice(REVOKED_SHOWN))
  return all.filter(c => !old.has(c))
}

/** A removed sandbox takes the certificates for its apps along, and the invitations to one */
export function forgetSandboxCertificates(sandbox: string, now = new Date(), env: NodeJS.ProcessEnv = process.env): void {
  const s = load(env)
  const its = s.certificates.filter(c => c.sandbox === sandbox && c.revoked_at === null)
  const invitations = s.invitations.filter(i => i.sandbox !== sandbox)
  // Nothing of it: nothing is written, nor a file made
  if (!its.length && invitations.length === s.invitations.length) return
  for (const c of its) c.revoked_at = now.toISOString()
  const certificates = [...new Set(its.map(c => c.owner))].reduce(withoutOldest, s.certificates)
  save({ ...s, certificates, invitations }, env)
}

const hashOf = (code: string) => createHash('sha256').update(code).digest('hex')
/** Also none from the future: the clock was set back, and would give it more than its 24 hours */
const open = (i: Invitation, now: Date) => Date.parse(i.created_at) <= now.getTime() && now.getTime() < Date.parse(i.expires_at)
const shown = ({ hash: _, ...info }: Invitation): InvitationInfo => info

/** Those that still work */
export function listInvitations(owner: string | undefined, now = new Date(), env: NodeJS.ProcessEnv = process.env): InvitationInfo[] {
  return look(env).invitations.filter(i => open(i, now) && (owner === undefined || i.owner === owner)).map(shown)
}

/** One at a time with makeCertificate. It makes the CA too, so that Traefik asks for its certificates before the first device has one */
export async function makeInvitation(owner: string, name: string, scope: CertificateScope, now = new Date(), env: NodeJS.ProcessEnv = process.env): Promise<{ info: InvitationInfo; code: string } | { error: string; status: 409 }> {
  const s = load(env)
  if (counted(s, owner, now) + s.invitations.filter(i => i.owner === owner && open(i, now)).length >= MAX_CERTIFICATES) return { error: `at most ${MAX_CERTIFICATES} certificates and open invitations per user: revoke or cancel one first`, status: 409 }
  const ca = s.ca ?? await newCa(now, env)
  const code = randomBytes(32).toString('base64url')
  const info: InvitationInfo = { id: randomBytes(16).toString('hex'), owner, name, ...scope, created_at: now.toISOString(), expires_at: new Date(now.getTime() + INVITATION_MS).toISOString() }
  const fresh = load(env)
  save({ ...fresh, ca, invitations: [...fresh.invitations.filter(i => open(i, now)), { ...info, hash: hashOf(code) }] }, env)
  return { info, code }
}

/** What a link's code still stands for; null: unknown, used, cancelled or over */
export function lookInvitation(code: string, now = new Date(), env: NodeJS.ProcessEnv = process.env): InvitationInfo | null {
  const hash = hashOf(code)
  const i = look(env).invitations.find(v => v.hash === hash && open(v, now))
  return i ? shown(i) : null
}

/** owner: only one of theirs. null: there is none */
export function cancelInvitation(id: string, owner: string | undefined, now = new Date(), env: NodeJS.ProcessEnv = process.env): InvitationInfo | null {
  const s = load(env)
  const i = s.invitations.find(v => v.id === id && open(v, now) && (owner === undefined || v.owner === owner))
  if (!i) return null
  save({ ...s, invitations: s.invitations.filter(v => v !== i) }, env)
  return shown(i)
}

/** What the web needs to ask for one, and to say what it asks for */
export function certificateSettings(env: NodeJS.ProcessEnv = process.env): { required: boolean; ca: string | null } {
  const s = look(env)
  return { required: s.required, ca: s.ca?.cert ?? null }
}

/** The one shown, when it is its owner's for everything (shownNow); null for one of a sandbox's apps alone */
export function shownCertificate(sent: string | undefined, now = new Date(), env: NodeJS.ProcessEnv = process.env): CertificateInfo | null {
  const c = countingCertificate(sent, now, env)
  return c?.sandbox === null ? c : null
}

/** The one shown, when it is for a program in a sandbox: it counts beside a credential of that sandbox alone */
export function programCertificate(sent: string | undefined, now = new Date(), env: NodeJS.ProcessEnv = process.env): CertificateInfo | null {
  const c = countingCertificate(sent, now, env)
  return c?.program ? c : null
}

/**
 * The certificate a browser showed, as Traefik passes it on (base64 of its DER; more than one: a comma between, its own
 * first), when it counts: of our CA, in the list, not revoked, in its dates. Traefik has only seen that the browser has
 * its key. Else null, whatever was sent. Also one of a sandbox's apps alone: look at its sandbox.
 */
export function countingCertificate(sent: string | undefined, now = new Date(), env: NodeJS.ProcessEnv = process.env): CertificateInfo | null {
  if (!sent) return null
  const s = look(env)
  if (!s.ca?.publicKey) return null
  let id: string
  try {
    const cert = new X509Certificate(Buffer.from(sent.split(',')[0], 'base64'))
    if (!cert.verify(s.ca.publicKey)) return null
    id = cert.serialNumber.toLowerCase()
  } catch { return null }
  const r = s.byId.get(id)
  return r && counts(r, now) ? r : null
}

/** The switch */
export function requireCertificates(on: boolean, env: NodeJS.ProcessEnv = process.env): void {
  const s = load(env)
  // Without a file nothing was asked for either
  if (s.required !== on) save({ ...s, required: on }, env)
}
