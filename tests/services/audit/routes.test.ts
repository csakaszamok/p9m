import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

// Route modules through their real export: what the wrapper writes for them
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-routes-'))
vi.stubEnv('ADMIN_TOKEN', 'admin-secret')
vi.stubEnv('ACCESS_TOKENS_FILE', path.join(tmp, 'access-tokens.json'))
vi.stubEnv('SANDBOXES_DIR', path.join(tmp, 'sandboxes'))

const { createAuditWriter } = await import('../../../services/audit/writer')
const { setAuditWriterForTests } = await import('../../../services/audit/index')
const { createToken } = await import('../../../services/tokens')
const postToken = (await import('../../../routes/tokens/POST')).default
const deleteToken = (await import('../../../routes/tokens/[id]/DELETE')).default
const deleteSelf = (await import('../../../routes/tokens/self/DELETE')).default
const getSandbox = (await import('../../../routes/sandboxes/[name]/GET')).default
const postSandbox = (await import('../../../routes/sandboxes/POST')).default

let dir: string
let writer: ReturnType<typeof createAuditWriter>
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(tmp, 'audit-'))
  writer = createAuditWriter({ dir })
  setAuditWriterForTests(writer)
})
afterEach(() => { setAuditWriterForTests(null) })

const text = async () => {
  await writer.idle()
  return fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')).map(f => fs.readFileSync(path.join(dir, f), 'utf8')).join('')
}
const events = async () => (await text()).split('\n').filter(Boolean).map(l => JSON.parse(l))
const admin = { authorization: 'Bearer admin-secret', 'content-type': 'application/json' }

describe('audited routes', () => {
  it('POST tokens: the new token by its id, its name, expiry and scope; never its value', async () => {
    const res = await postToken(new Request('http://p9m.test/tokens', { method: 'POST', headers: admin, body: JSON.stringify({ name: 'ci', expires_in: '30d' }) }))
    expect(res.status).toBe(201)
    const { token, id } = await res.json() as { token: string; id: string }
    const [ev] = await events()
    expect(ev).toMatchObject({
      action: 'token.create', outcome: 'ok', status: 201,
      actor: { sub: 'admin', via: 'admin-token' },
      target: { kind: 'token', name: id, owner: 'admin' },
      detail: { name: 'ci', expires: '30d', scope: 'all' },
    })
    expect(await text()).not.toContain(token)
  })

  it('DELETE tokens/[id] and DELETE tokens/self: one action, the token from the path or the caller', async () => {
    const a = createToken('alice@example.com', 'a', '30d')
    expect((await deleteToken(new Request(`http://p9m.test/tokens/${a.info.id}`, { method: 'DELETE', headers: admin }))).status).toBe(200)
    const b = createToken('alice@example.com', 'b', '30d')
    expect((await deleteSelf(new Request('http://p9m.test/tokens/self', { method: 'DELETE', headers: { authorization: `Bearer ${b.token}` } }))).status).toBe(200)
    const evs = await events()
    expect(evs.map(e => [e.action, e.target])).toEqual([
      ['token.revoke', { kind: 'token', name: a.info.id, owner: 'alice@example.com' }],
      ['token.revoke', { kind: 'token', name: b.info.id, owner: 'alice@example.com' }],
    ])
    expect(evs[1].actor).toMatchObject({ sub: 'alice@example.com', via: 'token', token_id: b.info.id })
    expect(await text()).not.toContain(b.token)
  })

  it('GET sandboxes/[name]: recorded only when it asks for the Docker keys', async () => {
    // No credentials: the handler answers 401 before it looks the sandbox up
    expect((await getSandbox(new Request('http://p9m.test/sandboxes/box1'))).status).toBe(401)
    expect((await getSandbox(new Request('http://p9m.test/sandboxes/box1?include_keys=false'))).status).toBe(401)
    expect((await getSandbox(new Request('http://p9m.test/sandboxes/box1?include_keys=true'))).status).toBe(401)
    const evs = await events()
    expect(evs).toHaveLength(1)
    expect(evs[0]).toMatchObject({ action: 'sandbox.docker_keys.read', outcome: 'denied', status: 401, target: { kind: 'sandbox', name: 'box1' } })
  })
  it('DELETE tokens/[id] of a token that is not there: no owner', async () => {
    expect((await deleteToken(new Request('http://p9m.test/tokens/nope', { method: 'DELETE', headers: admin }))).status).toBe(404)
    const [ev] = await events()
    expect(ev).toMatchObject({ action: 'token.revoke', outcome: 'failed', target: { kind: 'token', name: 'nope' } })
    expect(ev.target.owner).toBeUndefined()
  })

  it('POST sandboxes refused: no name is in the detail, whatever was sent', async () => {
    const post = (body: unknown) => postSandbox(new Request('http://p9m.test/sandboxes', { method: 'POST', headers: admin, body: JSON.stringify(body) }))
    expect((await post({ name: 'shop' })).status).toBe(400)
    expect((await post({ name: { secret: 1 }, compose: 'x' })).status).toBe(400)
    const evs = await events()
    expect(evs.map(e => [e.action, e.outcome, e.detail?.name])).toEqual([
      ['sandbox.create', 'failed', undefined],
      ['sandbox.create', 'failed', undefined],
    ])
    expect(await text()).not.toContain('shop')
  })
  it('POST sandboxes with host folders: which were asked for, refused or not', async () => {
    const mounts = [{ host: '/srv/a', target: '/mnt/a', readonly: true }, { host: '/srv/b' }, null]
    expect((await postSandbox(new Request('http://p9m.test/sandboxes', { method: 'POST', headers: admin, body: JSON.stringify({ runtime: 'nope', mounts }) }))).status).toBe(400)
    expect((await events())[0].detail?.mounts).toBe('/srv/a:/mnt/a:ro, /srv/b::rw, ::rw')
  })
  it('POST sandboxes with other things in that list: only the texts, and no more of them than a create takes', async () => {
    const post = (mounts: unknown) => postSandbox(new Request('http://p9m.test/sandboxes', { method: 'POST', headers: admin, body: JSON.stringify({ runtime: 'nope', mounts }) }))
    expect((await post([{ host: { toString: 1 } }, { host: ['/x'], target: 7, readonly: 1 }, 'x', { host: '/srv/a' }])).status).toBe(400)
    expect((await post(Array.from({ length: 5000 }, () => ({ host: '/' })))).status).toBe(400)
    const [first, second] = await events()
    expect(first.detail?.mounts).toBe('::rw, ::rw, ::rw, /srv/a::rw')
    expect(second.detail?.mounts).toBe(Array.from({ length: 50 }, () => '/::rw').join(', '))
  })
})
