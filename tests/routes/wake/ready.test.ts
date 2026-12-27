import { describe, it, expect, vi } from 'vitest'
import { ownRequest, readyKey } from '../../../services/appAccess/certificate'

const appReady = vi.fn(async (host: string) => host === 'shop-redmine.lvh.me' ? { ready: false, service: 'redmine' } : { ready: null })
vi.mock('../../../services/appReady', () => ({ appReady }))
let asked = false
vi.mock('../../../services/consoleTls', () => ({ certificatesAsked: () => asked }))
const { default: handler } = await import('../../../routes/wake/ready/GET')

describe('GET /wake/ready', () => {
  it("whether the address's app answers, for the waiting page on the sandbox's own host (CORS, no credentials)", async () => {
    const res = await handler(new Request('http://localhost/wake/ready?host=shop-redmine.lvh.me'))
    expect(res.status).toBe(200)
    expect(res.headers.get('access-control-allow-origin')).toBe('*')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(await res.json()).toEqual({ ready: false, service: 'redmine' })
  })
  it('while the server asks for certificates: only with the key of its own waiting page', async () => {
    asked = true
    try {
      appReady.mockClear()
      const host = 'shop-redmine.lvh.me', ask = (key: string) => handler(new Request(`http://localhost/wake/ready?host=${host}${key && `&key=${key}`}`))
      for (const key of ['', 'x', readyKey('other.lvh.me'), ownRequest(host), readyKey(host, Date.now() - 7 * 60_000)]) expect((await ask(key)).status, key).toBe(403)
      expect(appReady).not.toHaveBeenCalled()
      expect(await (await ask(readyKey(host))).json()).toEqual({ ready: false, service: 'redmine' })
    } finally { asked = false }
  })
  it('without a host: 400', async () => {
    expect((await handler(new Request('http://localhost/wake/ready'))).status).toBe(400)
  })
})
