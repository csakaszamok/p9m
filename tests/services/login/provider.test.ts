import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { OIDC_TIMEOUT_MS } from '../../../services/login/client'
import { createLoginCore } from '../../../services/login/core'

/** A sign-in provider that takes the call and never answers, at the paths named in hangs */
let hangs: string[] = []
let server: http.Server
let env: NodeJS.ProcessEnv
beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (hangs.includes(req.url!)) return
    const issuer = env.OIDC_ISSUER
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ issuer, authorization_endpoint: `${issuer}/auth`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`, response_types_supported: ['code'] }))
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  env = { SESSION_SECRET: 's', PUBLIC_URL: 'http://p9m.x.test', OIDC_ISSUER: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, OIDC_CLIENT_ID: 'c', OIDC_CLIENT_SECRET: 's' } as NodeJS.ProcessEnv
})
afterAll(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)) })
afterEach(() => vi.restoreAllMocks())

describe('a provider that takes the call and never answers', () => {
  it('is given up on before the web gives up on the login service, the two calls of a sign-in together too', async () => {
    const waits: number[] = []
    const timeout = AbortSignal.timeout.bind(AbortSignal)
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => { waits.push(ms); return timeout(100) })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const core = createLoginCore({ env })

    hangs = ['/.well-known/openid-configuration']
    await expect(core.call('oidc.begin', { site: 'user' })).rejects.toThrow()
    hangs = ['/token']
    // Asked again after a failure
    const { url, flow } = await core.call('oidc.begin', { site: 'user' })
    const state = new URL(url).searchParams.get('state')
    expect(await core.call('oidc.finish', { site: 'user', query: `?code=c&state=${state}`, flow })).toEqual({ ok: false, message: 'Sign-in failed, please try again' })

    expect(waits).toHaveLength(3)
    expect(waits[1] + waits[2]).toBeLessThan(OIDC_TIMEOUT_MS)
  }, 10_000)
})
