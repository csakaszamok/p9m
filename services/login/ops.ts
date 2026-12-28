import type { Principal } from '../principal'
import type { Role } from '../session'
import type { SshKeyInfo } from '../sshKeys'
import type { TokenExpiry, TokenInfo } from '../tokens'
import type { CertificateInfo, InvitationInfo, InvitationUse, MadeCertificate, OwnCertificate } from './certificates'
import type { SealRefusal } from './seal'

/**
 * What the web may ask of the login service: name → what is given and what comes back. A refusal is an answer, never an
 * exception; only a bad proof throws (ProofRefused), a call that makes no sense (CallRefused), and what is broken: an
 * unreadable file, no answer from the provider. A cookie here is its value, never a Set-Cookie header: the web makes
 * those (services/cookies.ts).
 */

export type Site = 'admin' | 'user' | 'hub'

export interface LoginOps {
  info: { in: {}; out: { oidc: boolean; provider: string; adminLogin: boolean; idleTimeout: number | null } }
  /** authorization: the header as it came; with a Bearer in it the session is not looked at. exp in seconds.
   * With the switch on a credential counts only with a certificate of the same user; a token limited to a sandbox also with
   * theirs for a program in that one. certificate: what Traefik passed on.
   * from: the sandbox whose own programs ask: a token limited to that one needs none. bare: asked where a certificate is
   * not what lets anyone in (the registry's sign-in: the registry itself asks for one). needs: no valid one came */
  prove: {
    in: { authorization?: string; session?: string; renew?: boolean; certificate?: string; from?: string; bare?: boolean }
    out: { signedIn: false; needs?: Needs } | { signedIn: true; proof: string; principal: Principal; session?: { value?: string; exp: number; idleLeft: number | null } }
  }
  /** For the Hub's pages; never a proof. iat in ms */
  'hub.session': { in: { cookie: string; certificate?: string }; out: { sub: string; name: string | null; iat: number } | null }
  /** of: with 'certificate', whose the browser sent, when it counts but is not the admin's */
  adminSignIn: {
    in: { user: string; password: string; address: string; site: 'admin' | 'hub'; certificate?: string }
    out: { ok: true; cookie: string } | { ok: false; why: 'off' | 'certificate' | 'throttled' | 'bad password' | 'unknown user'; waitMs?: number; of?: string | null }
  }
  'oidc.begin': { in: { site: Site }; out: { url: string; flow: string } }
  /** query: the callback's, as the provider made it */
  'oidc.finish': {
    in: { site: Site; query: string; flow?: string; certificate?: string }
    out: { ok: true; cookie: string; email: string; name: string | null; role: Role } | { ok: false; message: string }
  }
  /** sub: who was signed in; null when nobody was (any more) */
  signOut: { in: { session?: string; hub?: string }; out: { sub: string | null } }
  signOutAll: { in: { proof: string }; out: { at: number } | null }
  'tokens.list': { in: { proof: string }; out: TokenInfo[] }
  /** owner: another's token, for one sandbox; only with an admin's proof (the export the admin makes of a user's sandbox) */
  'tokens.create': { in: { proof: string; name: string; expiresIn: TokenExpiry; sandbox: string | null; owner?: string }; out: { token: string; info: TokenInfo } }
  /** The sandboxes a creator token reached; null when there is no such token for them */
  'tokens.revoke': { in: { proof: string; id: string }; out: { sandboxes: string[] } | null }
  'tokens.reach': { in: { sandbox: string }; out: string[] }
  'tokens.forget': { in: { sandbox: string }; out: null }
  /** false: no such creator token of theirs (any more), no sandbox name, or its list is full (CREATOR_MAX) */
  'tokens.addSandbox': { in: { proof: string; tokenId: string; sandbox: string }; out: boolean }
  'sshKeys.list': { in: { proof: string }; out: SshKeyInfo[] }
  'sshKeys.add': { in: { proof: string; key: string; name?: string }; out: { info: SshKeyInfo } | { error: string; status: 400 | 409 } }
  'sshKeys.remove': { in: { proof: string; id: string }; out: boolean }
  'sshKeys.signed': { in: { owner: string }; out: string }
  /** An admin: everyone's */
  'certificates.list': { in: { proof: string }; out: CertificateInfo[] }
  /** Not with a personal token's proof. owner: for another; only with an admin's proof. sandbox: for the apps of that one
   * alone; whose it is, is the web's to check, which decides who opens an app. program: for a program in it, only with a sandbox */
  'certificates.make': { in: { proof: string; name: string; owner?: string; sandbox?: string; program?: boolean }; out: MadeCertificate | { error: string; status: 400 | 409 } }
  /** Not with a personal token's proof. What it was; null when there is no such certificate for them */
  'certificates.revoke': { in: { proof: string; id: string }; out: CertificateInfo | null }
  /** A link's code that gives one certificate, once, for 24 hours: whoever may make a certificate. The code comes only here */
  'invitations.make': { in: { proof: string; name: string; owner?: string; sandbox?: string; program?: boolean }; out: { info: InvitationInfo; code: string } | { error: string; status: 400 | 409 } }
  /** Those still open; an admin: everyone's */
  'invitations.list': { in: { proof: string }; out: InvitationInfo[] }
  /** Not with a personal token's proof. What it was; null when there is no such open invitation for them */
  'invitations.cancel': { in: { proof: string; id: string }; out: InvitationInfo | null }
  /** In strict alone: a command's code that gives a project's folder a token and a certificate for the sandbox, once, for 5 minutes (invites.ts). Not with a personal token's proof. owner: another's; only an admin's proof */
  'projects.make': { in: { proof: string; sandbox: string; docker: boolean; owner?: string }; out: { code: string } | { error: string; status: 400 | 409 } }
  /** The code is all it takes: whoever opens the link has no sign-in. null: unknown, used, cancelled, over, or its user may not sign in any more */
  'invitations.look': { in: { code: string }; out: { owner: string; name: string; sandbox: string | null; program: boolean; expires_at: string } | null }
  'invitations.use': { in: { code: string }; out: MadeCertificate | { error: string; status: 409 } | null }
  /** What links gave at p9m-invite (invites.ts), for the audit log; written there, they are forgotten here */
  'invitations.uses': { in: Record<string, never>; out: InvitationUse[] }
  'invitations.reported': { in: { ids: string[] }; out: null }
  /** Whether the console asks for one (strict: before anything else; marked: p9m-login wrote down whether, so its folder is not lost), the CA's own (null: none was made), and whose the one given is when it counts;
   * of one for a sandbox's apps alone the sandbox, and no owner. name and expires_at: of the owner's. inviting: an invitation is open; uses: how many invitations.uses has */
  'certificates.check': { in: { certificate?: string }; out: { required: boolean; strict: boolean; marked: boolean; ca: string | null; owner: string | null; sandbox: string | null; program: boolean; name: string | null; expires_at: string | null; inviting: boolean; uses: number } }
  /** One for a day that only gets Purgatorium's own requests as far as Traefik's routes, and counts nowhere; null: there is no CA */
  'certificates.own': { in: Record<string, never>; out: OwnCertificate | null }
  /** The web's own word, and only ever the stricter one: counts where nothing is written down */
  'certificates.wasStrict': { in: Record<string, never>; out: null }
  /** On: only with an admin's session, and that admin's own certificate, so that it is known to work. Off: an admin's proof. strict: with on */
  'certificates.require': { in: { proof: string; on: boolean; strict?: boolean; certificate?: string }; out: { ok: true } | { ok: false; why: 'http' | 'certificate' } }
  /** Only with a browser session's proof: someone agrees, a token never does. For the keys also a token's, of a sandbox it reaches. owner: another's; only an admin's proof */
  'grant.make': {
    in: { proof: string; for: GrantFor; owner?: string }
    out: { code: string } | null
  }
  'grant.use': {
    in: { code: string; replaces?: string; tokenName?: string }
    out: { ok: true; token: string; info: TokenInfo; replaced: { id: string; sandboxes: string[] } | null; proof: string; principal: Principal } | { ok: false }
  }
  /** Of a grant for the keys: a proof for that one sandbox, and no token */
  'grant.keys': { in: { code: string }; out: { ok: true; proof: string; principal: Principal } | { ok: false } }
}

/**
 * What someone agreed to: a token for a sandbox, a creator token (with a sandbox: it reaches that one from the start),
 * or that whoever has the code reads that sandbox's Docker keys once (a project link)
 */
export type GrantFor = { kind: 'sandbox'; sandbox: string; docker?: boolean } | { kind: 'creator'; sandbox: string | null } | { kind: 'keys'; sandbox: string }

export interface LoginApi {
  call<K extends keyof LoginOps>(op: K, args: LoginOps[K]['in']): Promise<LoginOps[K]['out']>
}

/** What a program's request lacks while this server asks for certificates. 'certificate': one that counts. 'same user': one came, and it is not the token's user's, or the token is none: which of the two is not said. 'same sandbox': the same of one for a program in a sandbox */
export type Needs = 'certificate' | 'same user' | 'same sandbox'

/** What a sign-in is told that lacks its user's certificate. of: whose the browser sent, when it counts */
export const needsCertificate = (sub: string, of: string | null): string => of === null
  ? 'This server asks for a certificate of the user who signs in, and this browser gave none that counts'
  : `This browser sent the certificate of ${of}, and you are signing in as ${sub}. Close the browser, all its windows, open this page again and choose the certificate of ${sub}. If there is none on this device, ask the administrator for one`

/** The calls that carry a proof (the compiler keeps the list whole) */
type ProofOp = { [K in keyof LoginOps]: LoginOps[K]['in'] extends { proof: string } ? K : never }[keyof LoginOps]
const WITH_PROOF: Record<ProofOp, true> = {
  signOutAll: true, 'tokens.list': true, 'tokens.create': true, 'tokens.revoke': true, 'tokens.addSandbox': true,
  'sshKeys.list': true, 'sshKeys.add': true, 'sshKeys.remove': true, 'grant.make': true,
  'certificates.list': true, 'certificates.make': true, 'certificates.revoke': true, 'certificates.require': true,
  'invitations.make': true, 'invitations.list': true, 'invitations.cancel': true, 'projects.make': true,
}

/** A call's body at most, in bytes; and a proof's length: as long as the executor takes one (its header limit) */
export const MAX_BODY = 64 * 1024
export const MAX_PROOF = 256 * 1024
/** With a proof, room for that too: a creator token's names all its sandboxes */
export const bodyLimit = (op: string): number => MAX_BODY + (Object.hasOwn(WITH_PROOF, op) ? MAX_PROOF : 0)

/** The proof does not hold any more, or is not enough for the call. A 401 on the wire; never says what was given */
export class ProofRefused extends Error {
  readonly status = 401
  constructor(readonly why: SealRefusal | 'limited token' | 'signed out' | 'revoked token' | 'not an admin' | 'a token') {
    super(`the proof is refused: ${why}`)
    this.name = 'ProofRefused'
  }
}

/** What is asked for cannot be: names the field, never its value. A 400 on the wire */
export class CallRefused extends Error {
  readonly status = 400
  constructor(rule: string) {
    super(rule)
    this.name = 'CallRefused'
  }
}
