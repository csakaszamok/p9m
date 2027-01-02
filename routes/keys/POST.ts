import { audited } from '../../services/audit/audited'
import { keysRoute, setKey } from '../../services/keys/page'

export const openapi = {
  mcp: false,
  summary: 'Give a key, and the sandboxes of yours that may use it (signed in in the web UI)',
  description: 'Body: {name, sandboxes: ["p9m-…"], kind, …}. github: {token, repos: [{repo: "owner/repository", write?: true}]}, a fine-grained token only. web: {address: "https://api.example.com/v1", auth: {as: "bearer"} | {as: "basic", user} | {as: "header", header}, token}. p9m: {address, token, certificate?}, a token limited to one sandbox there. plain: {value}, which the ticked sandboxes get to see.',
  tags: ['keys'],
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: 'As GET /keys gives it, never with the secret' },
    400: { description: 'Not a name, an address, a token or a sandbox of yours' },
    401: { description: 'Unauthorized' },
    403: { description: 'Not from a browser session' },
    422: { description: 'Not kept, with why: the name is taken, or the other p9m server does not take the token' },
    503: { description: 'The service that holds the keys does not answer' },
  },
}

export default audited('POST keys', async (req: Request): Promise<Response> => keysRoute(req, p => setKey(req, p)))
