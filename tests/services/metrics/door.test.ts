import fs from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { LoginDownError } from '../../../services/login/client'
import { metricsAnswer, type DoorDeps } from '../../../services/metrics/door'

const TOKEN = 'metrics-token-of-this-test-0123456789'
const req = (headers: Record<string, string> = {}, remoteAddress = '172.20.0.1') => ({ headers, socket: { remoteAddress } }) as unknown as IncomingMessage
const right = { authorization: `Bearer ${TOKEN}` }
const deps = (over: Partial<DoorDeps> = {}) => ({
  token: TOKEN as string | null,
  text: vi.fn(() => 'p9m_sandboxes 1\n'),
  fromTraefik: vi.fn(async (ip: string | undefined) => ip === '172.18.0.2'),
  sandboxAt: vi.fn(async () => null as string | null),
  certificate: vi.fn(async () => ({ required: false, owner: null as string | null })),
  ...over,
}) satisfies DoorDeps
const TRAEFIK = '172.18.0.2'
let d: ReturnType<typeof deps>
beforeEach(() => { d = deps() })

describe('GET /metrics', () => {
  it('without a METRICS_TOKEN it is no address at all, whatever is sent', async () => {
    expect(await metricsAnswer(req(right), '127.0.0.1', deps({ token: null }))).toBeNull()
  })
  it('with the token: the values, as Prometheus reads them, kept by no cache', async () => {
    const a = await metricsAnswer(req(right), '127.0.0.1', d)
    expect(a).toMatchObject({ status: 200, body: 'p9m_sandboxes 1\n', headers: { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8', 'Cache-Control': 'no-store' } })
  })
  it('refuses everything else with 401, before anything is looked up', async () => {
    for (const authorization of [undefined, '', TOKEN, 'Bearer', 'Bearer ', `Bearer ${TOKEN}x`, `Bearer ${TOKEN.slice(1)}`, `Basic ${TOKEN}`, 'Bearer p9m_0123456789012345678901234567890123456789']) {
      const a = await metricsAnswer(req(authorization === undefined ? {} : { authorization }), '127.0.0.1', d)
      expect(a, String(authorization)).toMatchObject({ status: 401, headers: { 'WWW-Authenticate': 'Bearer' } })
      expect(a!.body).not.toContain('p9m_sandboxes')
    }
    for (const f of [d.text, d.fromTraefik, d.sandboxAt, d.certificate]) expect(f).not.toHaveBeenCalled()
  })
  it('a session cookie opens nothing here', async () => {
    expect(await metricsAnswer(req({ cookie: 'p9m_session=s' }), '127.0.0.1', d)).toMatchObject({ status: 401 })
  })
  it("a sandbox's own programs get nothing, the right token or not, through Traefik or not", async () => {
    vi.mocked(d.sandboxAt).mockResolvedValue('p9m-shop')
    for (const from of [TRAEFIK, '172.18.0.9']) {
      const a = await metricsAnswer(req(right, from), '172.18.0.9', d)
      expect(a, from).toMatchObject({ status: 403 })
      expect(a!.body).not.toContain('p9m_sandboxes')
    }
    expect(d.sandboxAt).toHaveBeenCalledWith('172.18.0.9')
    expect(d.text).not.toHaveBeenCalled()
  })
})

describe('GET /metrics on a server that asks for client certificates', () => {
  const asks = (owner: string | null) => deps({ certificate: vi.fn(async () => ({ required: true, owner })) })

  it('through Traefik: only with a certificate that counts, beside the token', async () => {
    expect(await metricsAnswer(req(right, TRAEFIK), '203.0.113.5', asks('admin'))).toMatchObject({ status: 200 })
    const a = await metricsAnswer(req(right, TRAEFIK), '203.0.113.5', asks(null))
    expect(a).toMatchObject({ status: 403 })
    expect(a!.body).toContain('certificate')
  })
  it('on the direct port: with the token alone, and the login service is not asked', async () => {
    d = asks(null)
    expect(await metricsAnswer(req(right), '172.20.0.1', d)).toMatchObject({ status: 200 })
    expect(d.certificate).not.toHaveBeenCalled()
  })
  it('a proxy that is not known for Traefik yet is no direct port', async () => {
    for (const h of ['x-forwarded-for', 'x-forwarded-host', 'x-real-ip', 'forwarded']) expect(await metricsAnswer(req({ ...right, [h]: '203.0.113.5' }, '172.18.0.77'), '172.18.0.77', asks(null)), h).toMatchObject({ status: 403 })
  })
  // certificates.check names no owner for one of a sandbox's alone, a program's too
  it('the refusal says which certificate counts here: a user\'s, not one for a sandbox', async () => {
    const a = await metricsAnswer(req(right, TRAEFIK), '203.0.113.5', asks(null))
    expect(JSON.parse(a!.body).error).toMatch(/a user's client certificate too.*one for a single sandbox does not count/)
  })
  it('the login service does not answer: 503, not the values', async () => {
    d = deps({ certificate: vi.fn(async () => { throw new LoginDownError() }) })
    expect(await metricsAnswer(req(right, TRAEFIK), '203.0.113.5', d)).toMatchObject({ status: 503 })
    expect(d.text).not.toHaveBeenCalled()
  })
})

describe('something goes wrong', () => {
  // server.ts has nobody after it to catch an error: one that got out would end the web
  it.each<[string, Partial<DoorDeps>]>([
    ['the certificate cannot be looked up', { certificate: async () => { throw new Error('p9m-login: certificates.check failed (500)') } }],
    ['whether it is a sandbox', { sandboxAt: async () => { throw new Error('boom') } }],
    ['whether it is Traefik', { fromTraefik: async () => { throw new Error('boom') } }],
    ['the values', { text: () => { throw new Error('boom') } }],
  ])('%s: 500 without the values or the reason, and the log has it', async (_, over) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const a = await metricsAnswer(req(right, over.certificate ? TRAEFIK : undefined), '203.0.113.5', deps(over))
    expect(a).toMatchObject({ status: 500 })
    expect(a!.body).not.toMatch(/boom|failed \(500\)|p9m_/)
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/^\[metrics\] .*(boom|failed \(500\))/))
    log.mockRestore()
  })
})

describe('server.ts', () => {
  const src = fs.readFileSync('server.ts', 'utf8')
  it('asks the door after what refuses the inside, never on the Hub, and before the routes', () => {
    const at = ['insideRefusal(path)', 'isHubHost(req.headers.host)', 'metricsAnswer(req, addressOf(req))', 'resolveRoutePath(path)'].map(s => src.indexOf(s))
    expect(at.every(i => i > 0)).toBe(true)
    expect([...at].sort((a, b) => a - b)).toEqual(at)
  })
  it('starts collecting once the executor is there', () => {
    expect(src).toMatch(/executorFound\.then\(\(\) => startMetrics\(\)\)/)
  })
})
