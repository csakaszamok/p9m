import { login, proverForTests } from '../../services/login/index'
import type { GrantFor } from '../../services/login/ops'
import { createSession } from '../../services/session'

/** The code of what this user agreed to in their browser, as POST /activate gets it. owner: another's, for an admin's */
export async function approvalOf(sub: string, what: GrantFor, { role = 'user', owner }: { role?: 'user' | 'admin'; owner?: string } = {}): Promise<string> {
  const who = proverForTests()!({ session: createSession(sub, role) })
  if (!who.signedIn) throw new Error(`${sub} is not signed in`)
  return (await login().call('grant.make', { proof: who.proof, for: what, ...(owner !== undefined ? { owner } : {}) }))!.code
}
