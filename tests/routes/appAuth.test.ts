import { describe, it, expect, vi } from 'vitest'

const seen: unknown[] = []
vi.mock('../../services/appAccess/decide', () => ({
  decide: vi.fn(async (r: unknown) => { seen.push(r); return { status: 200, headers: { Cookie: '', 'X-P9m-User': '' } } }),
}))
const { default: handler } = await import('../../routes/auth/app/GET')

describe('GET /auth/app (Traefik forwardAuth)', () => {
  it("passes Traefik's raw URI and the method, and vouches that the URI is raw", async () => {
    await handler(new Request('http://localhost/auth/app', { headers: { 'x-forwarded-host': 'shop-web.example.com', 'x-forwarded-proto': 'https', 'x-forwarded-uri': '/sw.js', 'x-forwarded-method': 'GET', cookie: 'a=1' } }))
    expect(seen.at(-1)).toEqual({ host: 'shop-web.example.com', proto: 'https', uri: '/sw.js', cookie: 'a=1', method: 'GET', rawUri: true })
  })
  it('no X-Forwarded-Method: no method', async () => {
    await handler(new Request('http://localhost/auth/app', { headers: { 'x-forwarded-host': 'shop-web.example.com', 'x-forwarded-uri': '/sw.js' } }))
    expect(seen.at(-1)).toMatchObject({ method: undefined, rawUri: true })
  })
})
