import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import fs from 'node:fs'
import { createServer, type Server } from 'node:https'
import type { AddressInfo } from 'node:net'
import type { TLSSocket } from 'node:tls'
import os from 'node:os'
import path from 'node:path'
import forge from 'node-forge'

// scripts/mcp-stdio.mjs with P9M_CERT, at a server that asks for a client certificate as Traefik does
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-stdio-')), pem = path.join(dir, 'program.pem')
let server: Server, url: string, own: string
const seen: { certificate: string | null; authorization?: string; body: string }[] = []

beforeAll(async () => {
  const keys = forge.pki.rsa.generateKeyPair(2048), c = forge.pki.createCertificate()
  c.publicKey = keys.publicKey; c.serialNumber = '01'
  c.validity.notAfter = new Date(Date.now() + 86_400_000)
  c.setSubject([{ shortName: 'CN', value: 'localhost' }]); c.setIssuer(c.subject.attributes)
  c.setExtensions([{ name: 'subjectAltName', altNames: [{ type: 2, value: 'localhost' }] }])
  c.sign(keys.privateKey, forge.md.sha256.create())
  own = forge.pki.certificateToPem(c)
  const key = forge.pki.privateKeyToPem(keys.privateKey)
  fs.writeFileSync(pem, own + key)
  server = createServer({ cert: own, key, requestCert: true, rejectUnauthorized: false }, (req, res) => {
    const shown = (req.socket as TLSSocket).getPeerCertificate()?.raw
    let body = ''
    req.on('data', d => { body += d }).on('end', () => {
      seen.push({ certificate: shown ? shown.toString('base64') : null, authorization: req.headers.authorization, body })
      if (!shown) { res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":"Unauthorized: a client certificate"}'); return }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { said: 'é' } }))
    })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  url = `https://localhost:${(server.address() as AddressInfo).port}`
})
afterAll(() => { server.close(); fs.rmSync(dir, { recursive: true }) })

const run = (env: Record<string, string>) => new Promise<{ out: string; err: string; code: number | null }>(done => {
  const p = spawn(process.execPath, ['scripts/mcp-stdio.mjs'], { env: { ...process.env, P9M_URL: url, P9M_TOKEN: 'p9m_x', NODE_EXTRA_CA_CERTS: pem, ...env } })
  let out = '', err = ''
  p.stdout.on('data', d => { out += d }); p.stderr.on('data', d => { err += d })
  p.on('close', code => done({ out, err, code }))
  p.stdin.on('error', () => {}).end('{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"x":"é"}}\n')
})

describe('mcp-stdio.mjs with a client certificate', () => {
  it('shows the one of P9M_CERT, and passes the message and the answer on as they are', async () => {
    const r = await run({ P9M_CERT: pem })
    expect(JSON.parse(r.out)).toEqual({ jsonrpc: '2.0', id: 1, result: { said: 'é' } })
    expect(seen.at(-1)).toEqual({ certificate: new X509Certificate(own).raw.toString('base64'), authorization: 'Bearer p9m_x', body: '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"x":"é"}}' })
  })
  it('without it: what the server says goes to the client', async () => {
    const r = await run({})
    expect(seen.at(-1)!.certificate).toBeNull()
    expect(JSON.parse(r.out)).toMatchObject({ id: 1, error: { message: expect.stringContaining('client certificate') } })
  })
  it('a file that is not there, or an http:// address: does not start', async () => {
    for (const [env, said] of [[{ P9M_CERT: path.join(dir, 'none') }, 'P9M_CERT'], [{ P9M_CERT: pem, P9M_URL: 'http://localhost:1' }, 'https://']] as const) {
      const r = await run(env)
      expect(r.code).toBe(1); expect(r.err).toContain(said); expect(r.out).toBe('')
    }
  })
})
