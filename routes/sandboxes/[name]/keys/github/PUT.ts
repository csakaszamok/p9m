import { audited } from '../../../../../services/audit/audited'
import { keysRoute, setGithub } from '../../../../../services/keys/page'

export const openapi = {
  mcp: false,
  summary: "Give a sandbox the use of a GitHub token, for these repositories (its owner, signed in in the web UI)",
  description: 'Body: {token?, repos: [{repo: "owner/repository", write?: true}]}. write: the sandbox may push to it too; left out, or the repository as a plain text, it only reads. A fine-grained token only (github_pat_…); without token the one that is there stays, for other repositories. It is kept in memory: a restart of p9m-keys forgets it. Only from a browser session of the owner: no token can, ADMIN_TOKEN included, and no admin for another.',
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: 'As GET /sandboxes/:name/keys gives it, never with the token' },
    400: { description: 'Not a fine-grained token, or not a repository' },
    401: { description: 'Unauthorized' },
    403: { description: "Not from a browser session of the sandbox's owner" },
    404: { description: 'Sandbox not found' },
    409: { description: 'No token was given, and none is kept' },
    503: { description: 'The service that holds the tokens does not answer' },
  },
}

export default audited('PUT sandboxes/[name]/keys/github', async (req: Request): Promise<Response> => keysRoute(req, (w, p) => setGithub(req, w, p)))
