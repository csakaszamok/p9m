import { arrayOf, bool, nullable, object, oneOf, str, tagged, type Check } from '../executor/schema'
import { certificateProblem, checkGiven, P9M_TOKEN, serverOf, type Reach, type Ways } from './p9m'
import { repoOf } from './request'
import type { Kept, WebAuth } from './store'
import { CLAUDE_LOGIN, webAddressOf, webTokenProblem, WEB_TOKEN_MAX } from './webService'
import type { Repo } from './wire'

/** Another p9m server, as its owner gives it: an address, a token limited to one sandbox there, and a program's client
 * certificate with its key for a server that asks for one */
export interface P9mGiven { address: string; token: string; certificate: string | null }
/** What an owner gives for a key. For GitHub token null: the one that is there stays, for these repositories. Of the others all of
 * it each time, so that no token goes to an address it was not given for */
export type Given =
  | { kind: 'github'; token: string | null; repos: Repo[] }
  | ({ kind: 'p9m' } & P9mGiven)
  | { kind: 'web'; address: string; auth: WebAuth; token: string }
  | { kind: 'plain'; value: string }

/** What a fine-grained personal access token looks like. A classic one (ghp_) opens everything its user can: not taken */
export const GITHUB_TOKEN = /^github_pat_[A-Za-z0-9_]{20,300}$/
export const REPOS_MAX = 50
export const CERTIFICATE_MAX = 16 * 1024
export const VALUE_MAX = 16 * 1024

export const REPO_NAME: Check<string> = (v, at) => typeof v === 'string' && repoOf(v) === v ? { ok: true, value: v } : { ok: false, rule: `${at}: not a repository` }
const ADDRESS = str(undefined, 300)
const AUTH = tagged<WebAuth>('as', { bearer: object({ as: oneOf('bearer') }), basic: object({ as: oneOf('basic'), user: str(undefined, 320) }), header: object({ as: oneOf('header'), header: str(undefined, 64) }) })
/** With its lines, as it is typed; not an empty one */
const text = (max: number): Check<string> => (v, at) => typeof v === 'string' && v.length > 0 && v.length <= max ? { ok: true, value: v } : { ok: false, rule: `${at}: not a text of 1 to ${max} characters` }
export const GIVEN: Check<Given> = tagged<Given>('kind', {
  github: object({ kind: oneOf('github'), token: nullable(str(GITHUB_TOKEN, 400)), repos: arrayOf(object<Repo>({ repo: REPO_NAME, write: bool }), REPOS_MAX) }),
  p9m: object({ kind: oneOf('p9m'), address: ADDRESS, token: str(P9M_TOKEN, 47), certificate: nullable(text(CERTIFICATE_MAX)) }),
  web: object({ kind: oneOf('web'), address: ADDRESS, auth: AUTH, token: text(WEB_TOKEN_MAX) }),
  plain: object({ kind: oneOf('plain'), value: text(VALUE_MAX) }),
})

/** Why it is not taken, as far as it can be told without asking anybody; null: nothing is wrong with it */
export function givenProblem(g: Given): string | null {
  switch (g.kind) {
    case 'github': return g.repos.length ? null : 'Name at least one repository: owner/repository'
    case 'p9m': {
      const s = serverOf(g.address)
      return 'error' in s ? s.error : g.certificate === null ? null : certificateProblem(g.certificate)
    }
    case 'web': {
      const a = webAddressOf(g.address)
      return 'error' in a ? a.error : webTokenProblem(a.server, g.auth, g.token)
    }
    case 'plain': return !g.value ? 'The secret is missing' : CLAUDE_LOGIN.test(g.value) ? 'This is a Claude login, which Anthropic lets no other service keep or pass on' : null
  }
}

/** What is kept of it, made from what was there (GitHub's token when only its list changes); or why nothing is */
export async function keptOf(g: Given, ways: Ways, allowed: Reach): Promise<{ error: string } | ((old: Kept | null) => Kept | null)> {
  const problem = givenProblem(g)
  if (problem) return { error: problem }
  switch (g.kind) {
    case 'github': return old => {
      const token = g.token ?? (old?.kind === 'github' ? old.token : null)
      return token === null ? null : { kind: 'github', token, repos: g.repos }
    }
    case 'p9m': {
      const found = await checkGiven(g, ways, allowed)
      return 'error' in found ? found : () => ({ kind: 'p9m', ...found, token: g.token, certificate: g.certificate })
    }
    case 'web': {
      const { server, path } = webAddressOf(g.address) as Exclude<ReturnType<typeof webAddressOf>, { error: string }>
      return () => ({ kind: 'web', server, path, auth: g.auth, token: g.token })
    }
    case 'plain': return () => ({ kind: 'plain', value: g.value })
  }
}
