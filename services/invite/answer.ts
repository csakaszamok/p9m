import { isAdminOwner } from '../allowlist'
import type { MadeCertificate } from '../login/certificates'
import { publicUrl } from '../publicUrl'
import { userUrl } from '../userHost'

/** What the page of an invitation link gets (ui/invite.js): from the console and from p9m-invite alike. */

/** A link's code: 32 bytes */
export const CODE = /^[A-Za-z0-9_-]{43}$/

/** opens: the address to open once the certificate is installed; null: an app's, which its owner gives */
export interface Invited { owner: string; name: string; sandbox: string | null; program: boolean; expires_at: string; opens: string | null }
export interface Given { owner: string; name: string; sandbox: string | null; program: boolean; file: string; password: string; pem: string; opens: string | null }

/** Where its owner signs in */
export const consoleOf = (owner: string, env: NodeJS.ProcessEnv = process.env): string => isAdminOwner(owner, env) ? publicUrl(env) : userUrl(env)
const opens = (i: { owner: string; sandbox: string | null }, env?: NodeJS.ProcessEnv) => i.sandbox ? null : consoleOf(i.owner, env)

export const invited = (i: Omit<Invited, 'opens'>, env?: NodeJS.ProcessEnv): Invited => ({ owner: i.owner, name: i.name, sandbox: i.sandbox, program: i.program, expires_at: i.expires_at, opens: opens(i, env) })
export const given = ({ info: i, file, password, pem }: MadeCertificate, env?: NodeJS.ProcessEnv): Given => ({ owner: i.owner, name: i.name, sandbox: i.sandbox, program: i.program, file, password, pem, opens: opens(i, env) })

/** 410 and not 404: Traefik puts its own page in place of every 404 */
export const OVER = 'This link does not work: it was used already, it is older than 24 hours, or it was cancelled'
export const COMMAND_OVER = 'This command does not work: it was used already, or it is older than 5 minutes. Get a new one in Purgatorium: the sandbox, Let your agent deploy, Connect a project'
export const COMMAND_TOO_MANY = 'You have as many certificates as a user may have. Revoke one, or ask the administrator of this server to, then get a new command.'
export const TOO_MANY = 'You have as many certificates as a user may have. Ask the administrator of this server to revoke one, then open this link again.'
