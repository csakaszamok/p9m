import type { Given, Invited } from '../invite/answer'
import type { ProjectAccess } from '../invite/project'

/**
 * What p9m-invite may ask of the login service, on a socket of its own: whether anybody has an invitation open while
 * nobody gets in without a certificate (only then does it listen), what a link's code stands for, and its certificate,
 * once. project: of a command that connects a project's folder to a sandbox, a token and a certificate for that one, once.
 * address: the visitor's, for the audit log.
 */
export interface InvitesOps {
  open: { in: Record<string, never>; out: boolean }
  look: { in: { code: string }; out: Invited | null }
  use: { in: { code: string; address: string }; out: Given | { error: string; status: 409 } | null }
  project: { in: { code: string; address: string }; out: ProjectAccess | { error: string; status: 409 } | null }
}

export interface InvitesApi {
  call<K extends keyof InvitesOps>(op: K, args: InvitesOps[K]['in']): Promise<InvitesOps[K]['out']>
}
