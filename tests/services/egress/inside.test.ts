import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-egress-inside-'))
vi.stubEnv('SANDBOXES_DIR', path.join(root, 'sandboxes'))
vi.stubEnv('EGRESS_SETTINGS_FILE', path.join(root, 'egress.json'))
vi.stubEnv('EGRESS_SEEN_DIR', path.join(root, 'seen'))
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))
const events = vi.hoisted(() => [] as Array<{ action: string; channel: string; actor: { sub: string }; target?: { name: string }; detail?: Record<string, unknown> }>)
vi.mock('../../../services/audit/index', () => ({ recordEvent: vi.fn(async (e: (typeof events)[number]) => { events.push(e); return null }) }))

const { insideServer } = await import('../../../services/egress/inside')
const seen = await import('../../../services/egress/seen')
const { writeState } = await import('../../../services/executor/egressFiles')
const { forgetGateways } = await import('../../../services/egress/gateways')
const { forgetSandboxDir } = await import('../../../services/sandboxPaths')
const { settingsProblem, _resetSettingsForTests } = await import('../../../services/egress/settings')

const S = 'p9m-a', T = 'p9m-b'
const put = (name: string, ip: string) => {
  fs.mkdirSync(path.join(root, 'sandboxes', 'admin', name), { recursive: true })
  fs.writeFileSync(path.join(root, 'sandboxes', 'admin', name, 'docker-compose.yml'),
    `services:\n  egress:\n    networks:\n      egress-net: { ipv4_address: ${ip} }\n`)
  forgetSandboxDir()
  forgetGateways()
}

let server: Server
let base: string
beforeAll(async () => {
  server = insideServer()
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>(r => server.close(() => r())))

beforeEach(() => {
  fs.rmSync(path.join(root, 'sandboxes'), { recursive: true, force: true })
  seen.forget(S); seen.forget(T)
  put(S, '127.0.0.1')
  put(T, '10.214.1.1')
  writeState(S, { mode: 'block', baseList: false, gateway: true, entries: [{ host: 'secret-rule.example.com', by: 'alice', role: 'user', at: '2026-12-01T00:00:00.000Z' }] })
  writeState(T, { mode: 'block', baseList: false, gateway: true, entries: [] })
})

const post = (body: string) => fetch(`${base}/requests`, { method: 'POST', body, headers: { 'content-type': 'application/json' } })

describe('egress.request from inside', () => {
  it('written once for a new request, as the system with by: inside; not for a repeat, an allowed one or a 429', async () => {
    events.length = 0
    for (let i = 0; i < 100; i++) expect((await post(JSON.stringify({ host: 'npm.example.org', reason: `try ${i}` }))).status).toBe(201)
    await post(JSON.stringify({ host: 'secret-rule.example.com', reason: 'x' }))
    for (let i = 0; i < 30; i++) await post(JSON.stringify({ host: `h${i}.example.org`, reason: 'x' }))
    const asked = events.filter(e => e.action === 'egress.request')
    expect(asked).toHaveLength(20)
    expect(asked[0]).toMatchObject({ channel: 'system', actor: { sub: 'system' }, target: { name: S }, detail: { host: 'npm.example.org', reason: 'try 0', by: 'inside' } })
  })
})

describe('GET / and /requests', () => {
  it("the last 50 refusals of this sandbox only, and how to ask; nothing about rules", async () => {
    for (let i = 0; i < 60; i++) seen.noteRefused(S, { host: `h${i}.example${i}.org` }, 'not-allowed')
    seen.noteRefused(T, { host: 'theirs.example.org' }, 'not-allowed')
    for (const p of ['/', '/requests']) {
      const res = await fetch(base + p)
      expect(res.status, p).toBe(200)
      expect(res.headers.get('content-type')).toMatch(/application\/json/)
      const text = await res.text()
      const body = JSON.parse(text)
      expect(body.refused).toHaveLength(50)
      expect(body.refused[0]).toMatchObject({ host: 'h59.example59.org', count: 1 })
      expect(typeof body.howToAsk).toBe('string')
      expect(body.howToAsk).toMatch(/POST \/requests/)
      expect(text).not.toMatch(/theirs|secret-rule|p9m-a|p9m-b|alice/)
      expect(Object.keys(body.refused[0]).sort()).toEqual(['count', 'host', 'last'])
    }
  })
  it('other paths and methods: 404 and 405', async () => {
    expect((await fetch(base + '/rules')).status).toBe(404)
    expect((await fetch(base + '/requests', { method: 'DELETE' })).status).toBe(405)
  })
})

describe('POST /requests', () => {
  it('201: asked', async () => {
    const res = await post(JSON.stringify({ host: 'pkg.example.org', port: 8443, reason: 'build needs it' }))
    expect(res.status).toBe(201)
    expect((await res.json()).status).toBe('asked')
    expect(seen.waitingOf(S)).toEqual([expect.objectContaining({ host: 'pkg.example.org', port: 8443, asked: expect.objectContaining({ reason: 'build needs it', by: 'inside' }) })])
    expect(seen.waitingOf(T)).toEqual([])
  })
  it('201: already allowed, and says so', async () => {
    const res = await post(JSON.stringify({ host: 'secret-rule.example.com', reason: 'x' }))
    expect(res.status).toBe(201)
    expect((await res.json()).status).toBe('allowed')
  })
  it('429 past the open requests', async () => {
    for (let i = 0; i < 20; i++) expect((await post(JSON.stringify({ host: `h${i}.example.org`, reason: 'r' }))).status).toBe(201)
    expect((await post(JSON.stringify({ host: 'one-more.example.org', reason: 'r' }))).status).toBe(429)
  })
  it('400 for a target that is not one, or a body that is not that JSON', async () => {
    for (const body of ['not json', '[]', 'null', '{}', JSON.stringify({ host: 'a b', reason: 'r' }), JSON.stringify({ host: 'x.example.org', port: 0, reason: 'r' }),
      JSON.stringify({ host: 'x.example.org', port: '443', reason: 'r' }), JSON.stringify({ host: 'x.example.org' }), JSON.stringify({ host: 'x.example.org', reason: 5 }),
      JSON.stringify({ host: 'x.example.org:443', port: 443, reason: 'r' }), JSON.stringify({ host: '0.0.0.0/0', reason: 'r' })]) {
      expect((await post(body)).status, body).toBe(400)
    }
    expect(seen.waitingOf(S)).toEqual([])
  })
  it("503 while the settings file is damaged, with a fixed text that tells nothing of the file; nothing waits", async () => {
    fs.writeFileSync(path.join(root, 'egress.json'), JSON.stringify({ base: [], never: ['planted secret entry'], newMode: 'block', ownersMayMonitor: true }))
    try {
      const res = await post(JSON.stringify({ host: 'pkg.example.org', reason: 'build needs it' }))
      expect(res.status).toBe(503)
      expect(settingsProblem()).toMatch(/planted secret entry/)
      const { error } = await res.json()
      expect(error).toBe("Asking is not possible right now: this server's outgoing traffic settings need its admin. Nothing was asked; try again later.")
      expect(error).not.toMatch(/planted|\//)
      expect(seen.waitingOf(S)).toEqual([])
      // the page itself still answers
      expect((await fetch(base + '/')).status).toBe(200)
    } finally {
      fs.rmSync(path.join(root, 'egress.json'), { force: true })
      _resetSettingsForTests()
    }
  })
  it('413 over 4 KB', async () => {
    const res = await post(JSON.stringify({ host: 'x.example.org', reason: 'r'.repeat(5000) }))
    expect(res.status).toBe(413)
    expect(seen.waitingOf(S)).toEqual([])
  })
})

describe('who is asking', () => {
  it('an address no sandbox has: 403, nothing told', async () => {
    put(S, '10.214.1.0')
    const res = await fetch(base + '/requests')
    expect(res.status).toBe(403)
    expect((await post(JSON.stringify({ host: 'x.example.org', reason: 'r' }))).status).toBe(403)
  })
})
