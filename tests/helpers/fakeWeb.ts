import { createServer, type IncomingMessage } from 'node:http'
import { startScriptProofServer } from '../../services/login/server'
import { testProofs } from './proofs'
import { testSocket } from './testSocket'

/** A web on a test socket that answers each request with what answer gives: [status, JSON] */
export async function fakeWeb(answer: (req: IncomingMessage, body: string) => [number, unknown] | Promise<[number, unknown]>): Promise<{ socket: string; close: () => Promise<void> }> {
  const socket = testSocket()
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', c => chunks.push(c))
    req.on('end', async () => {
      const [status, json] = await answer(req, Buffer.concat(chunks).toString('utf8'))
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(json))
    })
  })
  await new Promise<void>(r => server.listen(socket, r))
  return { socket, close: () => new Promise<void>(r => server.close(() => r())) }
}

export const ADMIN = { sub: 'admin', role: 'admin', via: 'admin-token' } as const

/** p9m-login's socket for the admin scripts; given: each proof it gave. Unless told otherwise the admin's, by a key of its own */
export async function scriptLogin(proof: () => string = () => testProofs().prove(ADMIN)): Promise<{ socket: string; given: string[]; close: () => Promise<void> }> {
  const socket = testSocket(), given: string[] = []
  const server = await startScriptProofServer({ path: socket, proof: () => { const p = proof(); given.push(p); return p } })
  return { socket, given, close: () => server.close() }
}
