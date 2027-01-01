/** What a sandbox asks of p9m-keys for GitHub: only what git itself sends, read strictly. Nothing here knows a token */
export interface Ask {
  /** owner/name as GitHub compares them: lower case, without .git */
  repo: string
  /** A push: only to a repository the owner gave for writing (server.ts) */
  write: boolean
  /** The path at github.com, made anew from its parts: never the text that came */
  path: string
}
export type Refusal = { status: number; error: string }

/** With _ : the users a company manages at GitHub (name_company) */
const OWNER = '[A-Za-z0-9](?:[A-Za-z0-9_-]{0,38})'
const NAME = '[A-Za-z0-9._-]{1,100}'
/** A repository as it is typed on the page */
export const REPO = new RegExp(`^${OWNER}/${NAME}$`)
const GIT = new RegExp(`^/github/(${OWNER})/(${NAME})/(info/refs|git-upload-pack|git-receive-pack)$`)

/** owner/name in the form it is kept and compared in; null for one that is none */
export function repoOf(text: string): string | null {
  const repo = text.replace(/\.git$/i, '')
  return REPO.test(repo) && !/\/\.{1,2}$/.test(repo) ? repo.toLowerCase() : null
}

/** What is asked for, or why not. url: the request's own line, as it came */
export function askOf(method: string, url: string): Ask | Refusal {
  const at = url.indexOf('?')
  const path = at < 0 ? url : url.slice(0, at), query = at < 0 ? '' : url.slice(at + 1)
  // No way to write one path in two forms: what GitHub reads is what was judged here
  if (!/^\/[A-Za-z0-9._/-]*$/.test(path) || path.includes('//') || /\/\.{1,2}(\/|$)/.test(path)) return { status: 400, error: 'Not a path of git' }
  const m = GIT.exec(path)
  if (!m) return { status: 404, error: 'Only git over HTTP is here: /github/<owner>/<repository>' }
  const [, owner, name, what] = m
  const repo = repoOf(`${owner}/${name}`)
  if (!repo) return { status: 400, error: 'Not the name of a repository' }
  const to = `/${repo}.git/${what}`
  if (what === 'info/refs') {
    if (method !== 'GET') return { status: 405, error: 'GET only' }
    if (query !== 'service=git-upload-pack' && query !== 'service=git-receive-pack') return { status: 403, error: 'Only git clone, git fetch and git push' }
    return { repo, write: query === 'service=git-receive-pack', path: `${to}?${query}` }
  }
  if (method !== 'POST') return { status: 405, error: 'POST only' }
  if (query) return { status: 403, error: 'Only git clone, git fetch and git push' }
  return { repo, write: what === 'git-receive-pack', path: to }
}
