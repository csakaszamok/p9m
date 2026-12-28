#!/usr/bin/env node
// Purgatorium's MCP server over stdio, for clients (and checkers) that only start a local process.
// Reads JSON-RPC messages from stdin, one per line, POSTs each to a Purgatorium /mcp (Streamable HTTP)
// and writes the answers to stdout, one per line. Notifications get no answer. No dependencies.
//
//   P9M_URL=http://127.0.0.1:3000 P9M_TOKEN=p9m_… node scripts/mcp-stdio.mjs
//
// P9M_CERT=/path/to/program.pem: the client certificate, for a server that asks for one (the console, Certificates,
// "A program or an agent"): the certificate and its key in one file.
//
// stdout is the protocol channel: anything else goes to stderr.
import { readFileSync } from 'node:fs'
import { request } from 'node:https'
import { createInterface } from 'node:readline'

const base = (process.env.P9M_URL ?? 'http://127.0.0.1:3000').replace(/\/+$/, '')
const token = process.env.P9M_TOKEN ?? process.env.ADMIN_TOKEN ?? ''
const out = line => process.stdout.write(line + '\n')

let pem = null
if (process.env.P9M_CERT) {
  try { pem = readFileSync(process.env.P9M_CERT) } catch (err) { console.error(`[mcp-stdio] P9M_CERT: ${err.message}`); process.exit(1) }
  if (!base.startsWith('https://')) { console.error('[mcp-stdio] P9M_CERT needs an https:// P9M_URL'); process.exit(1) }
}

/** fetch, as far as it is needed here. Node's own shows no client certificate */
const post = (url, headers, body) => pem === null ? fetch(url, { method: 'POST', headers, body }) : new Promise((resolve, reject) => {
  const req = request(url, { method: 'POST', headers: { ...headers, 'Content-Length': Buffer.byteLength(body) }, cert: pem, key: pem }, res => {
    const parts = []
    res.on('data', d => parts.push(d)).on('error', reject)
      .on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, headers: { get: n => res.headers[n] ?? null }, text: async () => Buffer.concat(parts).toString() }))
  })
  req.on('error', reject).end(body)
})

/** The JSON-RPC answers in a response body: plain JSON, or the `data:` lines of an event stream. */
function answers(contentType, body) {
  if (!contentType.includes('text/event-stream')) return body.trim() ? [body.trim()] : []
  return body.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).filter(Boolean)
}

async function forward(line) {
  let id = null
  try { id = JSON.parse(line).id ?? null } catch { /* sent on as it is; the server answers the parse error */ }
  try {
    const res = await post(`${base}/mcp`, {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    }, line)
    const body = await res.text()
    let parsed = null
    try { parsed = JSON.parse(body) } catch { /* an event stream, or not JSON */ }
    if (!res.ok && parsed?.jsonrpc === undefined && !res.headers.get('content-type')?.includes('text/event-stream')) {
      // An HTTP error (401 without a token, 5xx), not a JSON-RPC answer: say it as one
      const message = parsed?.error?.message ?? parsed?.error ?? `HTTP ${res.status}`
      console.error(`[mcp-stdio] ${message}`)
      if (id !== null) out(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: String(message) } }))
      return
    }
    for (const a of answers(res.headers.get('content-type') ?? '', body)) out(a)
  } catch (err) {
    console.error(`[mcp-stdio] ${err.message}`)
    if (id !== null) out(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: `Purgatorium at ${base} did not answer` } }))
  }
}

// One request at a time, in order: an answer never overtakes an earlier one
let queue = Promise.resolve()
createInterface({ input: process.stdin }).on('line', line => {
  if (line.trim()) queue = queue.then(() => forward(line))
}).on('close', () => { queue.then(() => process.exit(0)) })
