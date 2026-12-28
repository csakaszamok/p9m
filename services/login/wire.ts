import { arrayOf, bool, name, nullable, object, oneOf, str, tagged, type Check } from '../executor/schema'
import { CODE } from '../invite/answer'
import { BOX_KEY } from './box'
import type { ForGateway } from './forGateway'
import type { InvitesOps } from './invites'
import { MAX_PROOF, type GrantFor, type LoginOps } from './ops'

/**
 * What each call takes on the login service's socket: anything else is refused before the core sees it. Texts a user
 * typed are taken as they are, whatever is in them: what is wrong with one is the core's to say.
 */

const text = (max: number) => str(/^[^]*$/, max)
/** What came in a header or an address of the web's: Node takes 16 KiB of headers */
const LONG = text(16 * 1024)
const NAME = text(200)
const ID = text(200)
/** An email address, at most (RFC 5321), or the admin; as the executor takes one */
const SUB = str(/^[^\u0000-\u001f\u007f]+$/, 320)
const PROOF = str(/^[\x20-\x7e]*$/, MAX_PROOF)
const proofOnly = object<{ proof: string }>({ proof: PROOF })
const sandboxOnly = object<{ sandbox: string }>({ sandbox: name })

const grantFor = tagged<GrantFor>('kind', {
  sandbox: object<{ kind: 'sandbox'; sandbox: string }>({ kind: oneOf('sandbox'), sandbox: name }),
  creator: object<{ kind: 'creator'; sandbox: string | null }>({ kind: oneOf('creator'), sandbox: nullable(name) }),
  keys: object<{ kind: 'keys'; sandbox: string }>({ kind: oneOf('keys'), sandbox: name }),
})

const ADDRESS = str(/^[0-9a-fA-F.:]+$/, 45)
/** p9m-invite's (invites.ts) */
export const INVITES_SCHEMAS: { [K in keyof InvitesOps]: Check<InvitesOps[K]['in']> } = {
  open: object<{}>({}),
  look: object<InvitesOps['look']['in']>({ code: str(CODE, 43) }),
  use: object<InvitesOps['use']['in']>({ code: str(CODE, 43), address: ADDRESS }),
  project: object<InvitesOps['project']['in']>({ code: str(CODE, 43), address: ADDRESS }),
}

/** One certificate of this server's CA in base64 has some 1,200 characters */
export const MAX_CERTIFICATE = 8 * 1024
export const CERTIFICATE = str(/^[A-Za-z0-9+/]+=*$/, MAX_CERTIFICATE)
/** p9m-gateway's (forGateway.ts) */
export const FOR_GATEWAY_SCHEMAS: { [K in keyof ForGateway]: Check<ForGateway[K]['in']> } = {
  counts: object<ForGateway['counts']['in']>({ certificate: CERTIFICATE }),
  pass: object<ForGateway['pass']['in']>({ certificate: CERTIFICATE, to: str(BOX_KEY, 59) }),
}

export const LOGIN_SCHEMAS: { [K in keyof LoginOps]: Check<LoginOps[K]['in']> } = {
  info: object<{}>({}),
  prove: object<LoginOps['prove']['in']>({ authorization: LONG, session: LONG, renew: bool, certificate: LONG, from: NAME, bare: bool }, { optional: ['authorization', 'session', 'renew', 'certificate', 'from', 'bare'] }),
  'hub.session': object<LoginOps['hub.session']['in']>({ cookie: LONG, certificate: LONG }, { optional: ['certificate'] }),
  adminSignIn: object<LoginOps['adminSignIn']['in']>({ user: LONG, password: LONG, address: text(200), site: oneOf('admin', 'hub'), certificate: LONG }, { optional: ['certificate'] }),
  'oidc.begin': object<LoginOps['oidc.begin']['in']>({ site: oneOf('admin', 'user', 'hub') }),
  'oidc.finish': object<LoginOps['oidc.finish']['in']>({ site: oneOf('admin', 'user', 'hub'), query: LONG, flow: LONG, certificate: LONG }, { optional: ['flow', 'certificate'] }),
  signOut: object<LoginOps['signOut']['in']>({ session: LONG, hub: LONG }, { optional: ['session', 'hub'] }),
  signOutAll: proofOnly,
  'tokens.list': proofOnly,
  'tokens.create': object<LoginOps['tokens.create']['in']>({ proof: PROOF, name: NAME, expiresIn: oneOf('30d', '90d', 'never'), sandbox: nullable(name), owner: SUB }, { optional: ['owner'] }),
  'tokens.revoke': object<LoginOps['tokens.revoke']['in']>({ proof: PROOF, id: ID }),
  'tokens.reach': sandboxOnly,
  'tokens.forget': sandboxOnly,
  'tokens.addSandbox': object<LoginOps['tokens.addSandbox']['in']>({ proof: PROOF, tokenId: ID, sandbox: name }),
  'sshKeys.list': proofOnly,
  'sshKeys.add': object<LoginOps['sshKeys.add']['in']>({ proof: PROOF, key: LONG, name: text(1000) }, { optional: ['name'] }),
  'sshKeys.remove': object<LoginOps['sshKeys.remove']['in']>({ proof: PROOF, id: ID }),
  'sshKeys.signed': object<LoginOps['sshKeys.signed']['in']>({ owner: SUB }),
  'certificates.list': proofOnly,
  'certificates.make': object<LoginOps['certificates.make']['in']>({ proof: PROOF, name: NAME, owner: SUB, sandbox: name, program: bool }, { optional: ['owner', 'sandbox', 'program'] }),
  'certificates.revoke': object<LoginOps['certificates.revoke']['in']>({ proof: PROOF, id: ID }),
  'invitations.make': object<LoginOps['invitations.make']['in']>({ proof: PROOF, name: NAME, owner: SUB, sandbox: name, program: bool }, { optional: ['owner', 'sandbox', 'program'] }),
  'invitations.list': proofOnly,
  'invitations.cancel': object<LoginOps['invitations.cancel']['in']>({ proof: PROOF, id: ID }),
  'projects.make': object<LoginOps['projects.make']['in']>({ proof: PROOF, sandbox: name, docker: bool, owner: SUB }, { optional: ['owner'] }),
  'invitations.look': object<LoginOps['invitations.look']['in']>({ code: text(200) }),
  'invitations.use': object<LoginOps['invitations.use']['in']>({ code: text(200) }),
  'invitations.uses': object<{}>({}),
  'invitations.reported': object<LoginOps['invitations.reported']['in']>({ ids: arrayOf(ID, 1000) }),
  'certificates.check': object<LoginOps['certificates.check']['in']>({ certificate: LONG }, { optional: ['certificate'] }),
  'certificates.require': object<LoginOps['certificates.require']['in']>({ proof: PROOF, on: bool, strict: bool, certificate: LONG }, { optional: ['strict', 'certificate'] }),
  'certificates.own': object<{}>({}),
  'certificates.wasStrict': object<{}>({}),
  'grant.make': object<LoginOps['grant.make']['in']>({ proof: PROOF, for: grantFor, owner: SUB }, { optional: ['owner'] }),
  'grant.use': object<LoginOps['grant.use']['in']>({ code: text(200), replaces: LONG, tokenName: NAME }, { optional: ['replaces', 'tokenName'] }),
  'grant.keys': object<LoginOps['grant.keys']['in']>({ code: text(200) }),
}
