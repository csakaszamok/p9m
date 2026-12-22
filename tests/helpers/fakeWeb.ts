import { createServer, type IncomingMessage } from 'node:http'
import { testSocket } from './testSocket'

/** A web on a test socket that answers each request with what answer gives: [status, JSON] */
export async function fakeWeb(answer: (req: IncomingMessage, body: string) => [number, unknown]): Promise<{ socket: string; close: () => Promise<void> }> {
  const socket = testSocket()
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const [status, json] = answer(req, Buffer.concat(chunks).toString('utf8'))
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(json))
    })
  })
  await new Promise<void>(r => server.listen(socket, r))
  return { socket, close: () => new Promise<void>(r => server.close(() => r())) }
}
