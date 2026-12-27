import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, it, expect } from 'vitest'
import { setLoginForTests } from '../../../services/login/index'
import type { LoginApi } from '../../../services/login/ops'
import { _resetAsked, syncConsoleTls } from '../../../services/consoleTls'
import { traefikAccessConfig, refreshRunningLinks } from '../../../services/appAccess/traefik'

// The switch is off, but where a test says so
beforeAll(async () => {
  process.env.TRAEFIK_DYNAMIC_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'access-dyn-'))
  setLoginForTests({ call: async () => ({ required: false, ca: null, owner: null, sandbox: null }) } as unknown as LoginApi)
  await syncConsoleTls()
})
afterAll(() => { setLoginForTests(null); _resetAsked() })

describe('the middlewares Traefik reads', () => {
  it('while certificates are asked for: public or not, each visitor\'s goes to /auth/app and no further', () => {
    const { middlewares } = traefikAccessConfig({ certificates: () => true, sandboxes: () => ['p9m-a', 'p9m-b'], access: (n: string): Record<string, 'public' | 'owner'> => n === 'p9m-a' ? { a: 'public' } : { b: 'owner' } }).http
    const chain = { chain: { middlewares: ['visitor-certificate@http', 'visitor-auth@http', 'visitor-done@http'] } }
    expect(middlewares).toEqual({
      'visitor-certificate': { passTLSClientCert: { pem: true } },
      'visitor-auth': { forwardAuth: { address: 'http://p9m-internal:3001/auth/app', trustForwardHeader: true, authResponseHeaders: ['X-P9m-User', 'Cookie'] } },
      'visitor-done': { headers: { customRequestHeaders: { 'X-Forwarded-Tls-Client-Cert': '', 'x-p9m-own': '' } } },
      'access-p9m-a': chain, 'access-p9m-b': chain,
    })
  })
  it('while they are not: only a sandbox with an app that asks for one by itself has the chain', () => {
    const { middlewares } = traefikAccessConfig({ certificates: () => false, sandboxes: () => ['p9m-a', 'p9m-b'], access: (n: string): Record<string, 'public' | 'certificate'> => n === 'p9m-a' ? { a: 'public', b: 'certificate' } : { b: 'public' } }).http
    expect(middlewares!['access-p9m-a']).toEqual({ chain: { middlewares: ['visitor-certificate@http', 'visitor-auth@http', 'visitor-done@http'] } })
    expect(middlewares!['access-p9m-b']).toHaveProperty('headers')
    expect(Object.keys(middlewares!).sort()).toEqual(['access-p9m-a', 'access-p9m-b', 'visitor-auth', 'visitor-certificate', 'visitor-done'])
  })
  it('a middleware for every sandbox: a no-op when all its apps are public, forwardAuth otherwise', () => {
    const cfg = traefikAccessConfig({
      sandboxes: () => ['p9m-a', 'p9m-b', 'p9m-c'],
      access: (n: string): Record<string, 'public' | 'domain' | 'owner'> | null => n === 'p9m-a' ? { a: 'public' as const } : n === 'p9m-b' ? { b1: 'public' as const, b2: 'owner' as const } : null,
    })
    expect(cfg.http.middlewares!['access-p9m-a']).toEqual({ headers: { customRequestHeaders: { 'X-P9m-User': '' } } })
    expect(cfg.http.middlewares!['access-p9m-b']).toEqual({ forwardAuth: { address: 'http://p9m-internal:3001/auth/app', trustForwardHeader: true, authResponseHeaders: ['X-P9m-User', 'Cookie'] } })
    // Never seen running (just created): forwardAuth until its labels are known, never open by not knowing
    expect(cfg.http.middlewares!['access-p9m-c']).toHaveProperty('forwardAuth')
  })
  // Traefik refuses a whole configuration that has an empty map ("routers cannot be a standalone element"),
  // which would drop every sandbox's access middleware with it
  it('an empty section is left out, never sent as an empty map', () => {
    expect(traefikAccessConfig({ sandboxes: () => [], access: () => null })).toEqual({ http: {} })
    expect(traefikAccessConfig({ sandboxes: () => ['p9m-a'], access: () => null }).http).not.toHaveProperty('routers')
  })
  // Review Focus 1: a new owner-only label reaches Traefik's answer after one refresh of the running sandboxes
  it('refreshRunningLinks reads the links of the running sandboxes only', async () => {
    const asked: string[] = []
    await refreshRunningLinks({ running: async () => ['p9m-a', 'p9m-a', 'p9m-b'], links: async n => { asked.push(n); return [] } })
    expect(asked).toEqual(['p9m-a', 'p9m-b'])
  })
  it('four owners whose Docker drips its answer do not hold every place: two each while others wait', async () => {
    const slow = Array.from({ length: 24 }, (_, i) => `p9m-slow${i}`), quick = Array.from({ length: 6 }, (_, i) => `p9m-q${i}`), asked: string[] = []
    let end = () => {}
    const dripped = new Promise<void>(r => { end = r })
    const round = refreshRunningLinks({
      running: async () => [...slow, ...quick], away: () => false, unread: () => false, ownerOf: n => n.startsWith('p9m-slow') ? `eve${Number(n.slice(8)) % 4}` : 'ann',
      links: async n => { asked.push(n); if (n.startsWith('p9m-slow')) await dripped; return [] },
    })
    await new Promise(r => setTimeout(r, 20))
    expect(asked.filter(n => n.startsWith('p9m-q'))).toEqual(quick)
    // And with nobody else there, four each
    expect(asked.filter(n => n.startsWith('p9m-slow'))).toHaveLength(16)
    end()
    expect((await round).size).toBe(30)
  })
})

describe('the routers of granted app names', () => {
  const link = (url: string, subdomain?: string) => ({ url, port: 80, service: 'web', access: 'owner' as const, ...(subdomain ? { subdomain } : {}) })
  const cfg = (o: Record<string, unknown> = {}) => traefikAccessConfig({
    sandboxes: () => ['p9m-shop'], access: () => ({ 'shop-aaa': 'owner' as const }),
    running: () => new Map([['p9m-shop', [link('shop-aaa.example.com', 'aaa')]]]), grants: () => ['aaa'], problem: () => null,
    env: { HOST_DOMAIN: 'example.com' } as NodeJS.ProcessEnv, ...o,
  })
  it('one router per covered label: access, Sablier, the Host rewrite; the sandbox service; priority 2', () => {
    const c = cfg()
    expect(c.http.routers!['appname_p9m-shop_aaa']).toEqual({ rule: 'Host(`aaa.example.com`)', entryPoints: ['web', 'websecure'], priority: 2,
      middlewares: ['access-p9m-shop@http', 'sablier-p9m-shop@docker', 'apphost_p9m-shop_aaa@http'], service: 'frps-p9m-shop@docker' })
    expect(c.http.middlewares!['apphost_p9m-shop_aaa']).toEqual({ headers: { customRequestHeaders: { Host: 'shop-aaa.example.com' } } })
  })
  it("two sandboxes' names never make the same router (p9m-a with b-c, p9m-a-b with c)", () => {
    const c = traefikAccessConfig({
      sandboxes: () => ['p9m-a', 'p9m-a-b'], access: () => ({ x: 'owner' as const }),
      running: () => new Map([['p9m-a', [link('a-b-c.example.com', 'b-c')]], ['p9m-a-b', [link('a-b-c.example.com', 'c')]]]),
      grants: (n: string) => n === 'p9m-a' ? ['b-c'] : ['c'], problem: () => null, env: { HOST_DOMAIN: 'example.com' } as NodeJS.ProcessEnv,
    })
    expect(Object.keys(c.http.routers!)).toHaveLength(2)
  })
  it('a pattern: a router for each app it covers, none for a -tcp label', () => {
    const c = cfg({ grants: () => ['aaa-*'], running: () => new Map([['p9m-shop', [link('shop-aaa-api.example.com', 'aaa-api'), link('shop-aaa-web.example.com', 'aaa-web'), link('shop-aaa-x-tcp.example.com', 'aaa-x-tcp')]]]) })
    expect(Object.keys(c.http.routers!).sort()).toEqual(['appname_p9m-shop_aaa-api', 'appname_p9m-shop_aaa-web'])
  })
  it('no router: no subdomain, not a DNS label, not running, or the grant clashes now', () => {
    expect(cfg({ running: () => new Map([['p9m-shop', [link('shop-inner-web-port80.example.com')]]]) }).http).not.toHaveProperty('routers')
    expect(cfg({ running: () => new Map([['p9m-shop', [link('shop-aaa.example.com', 'a_b')]]]), grants: () => ['a-*'] }).http).not.toHaveProperty('routers')
    expect(cfg({ running: () => new Map() }).http).not.toHaveProperty('routers')
    expect(cfg({ problem: () => 'it overlaps the addresses of sandbox aaa' }).http).not.toHaveProperty('routers')
  })
})

describe('GET /traefik/access', () => {
  it('answers Traefik on the internal network; through Traefik (X-Forwarded-For): 404', async () => {
    const get = (await import('../../../routes/traefik/access/GET')).default
    expect((await get(new Request('http://p9m:3000/traefik/access', { headers: { 'x-forwarded-for': '1.2.3.4' } }))).status).toBe(404)
    const res = await get(new Request('http://p9m:3000/traefik/access'))
    expect(res.status).toBe(200)
    expect(await res.json()).toHaveProperty('http')
  })
})
