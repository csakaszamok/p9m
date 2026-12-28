import { afterEach, describe, expect, it } from 'vitest'
import type { IncomingMessage } from 'node:http'
import { insideRefusal, isPage, takeInside } from '../../services/insideDoor'
import { withLogin } from '../../services/login/context'
import { setLoginForTests } from '../../services/login/index'
import type { LoginApi } from '../../services/login/ops'

const req = (headers: Record<string, string>) => ({ headers }) as unknown as IncomingMessage

describe("the console's address from inside, in strict", () => {
  afterEach(() => setLoginForTests(null))

  it('no session gets there: the cookie goes, and the header with it; elsewhere both headers are as they were', () => {
    const inside = req({ 'x-p9m-inside': '1', cookie: 'p9m_session=x', authorization: 'Bearer t' })
    expect([takeInside(inside), inside.headers]).toEqual([true, { authorization: 'Bearer t' }])
    // Whatever it says: it only takes away
    for (const v of ['', '0', 'no']) expect(takeInside(req({ 'x-p9m-inside': v })), v).toBe(true)
    const outside = req({ cookie: 'p9m_session=x' })
    expect([takeInside(outside), outside.headers]).toEqual([false, { cookie: 'p9m_session=x' }])
  })
  it('only with a token that counts there; the registry asks its own question', async () => {
    let signedIn = false
    setLoginForTests({ call: async () => signedIn ? { signedIn, proof: 'p', principal: { sub: 'ann@x.test', role: 'user', via: 'token', tokenId: 'ab' } } : { signedIn, needs: 'certificate' } } as unknown as LoginApi)
    const at = (path: string, authorization?: string) => withLogin(authorization ? { authorization } : {}, async () => insideRefusal(path))
    for (const path of ['/', '/login', '/auth/oidc/start', '/invite', '/assets/app.js', '/swagger', '/wake', '/sandboxes', '/v2/authx', '/v2/auth/']) expect(await at(path), path).toMatchObject({ status: 401 })
    expect(await at('/sandboxes', 'Bearer t')).toEqual({ status: 401, error: expect.stringContaining('client certificate') })
    expect(await at('/v2/auth')).toBeNull()
    signedIn = true
    expect(await at('/sandboxes', 'Bearer t')).toBeNull()
  })
  it('and never a page', () => {
    for (const t of ['text/html', 'text/html; charset=utf-8', ' Text/HTML']) expect(isPage(t), t).toBe(true)
    for (const t of [null, '', 'application/json', 'text/plain', 'text/event-stream']) expect(isPage(t), String(t)).toBe(false)
  })
})
