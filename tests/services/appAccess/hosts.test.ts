import { describe, it, expect } from 'vitest'
import { accessOfHost, sandboxAccess } from '../../../services/appAccess/hosts'

// Each app's level by its link name (the first label of its address), as read from the containers' labels
const map = { 'shop-web': 'public' as const, 'shop-dom': 'domain' as const }
const deps = (over: Record<string, unknown> = {}) => ({
  sandboxOf: (h: string) => h.startsWith('shop-') ? 'p9m-shop' : null,
  ownerOf: () => 'bob@example.com',
  accessMap: () => map,
  pathsMap: () => null,
  fresh: async () => null,
  env: {} as NodeJS.ProcessEnv,
  ...over,
})

describe('accessOfHost', () => {
  it('an app host: its own level and the sandbox owner', async () => {
    expect(await accessOfHost('shop-dom.example.com', deps())).toEqual({ sandbox: 'p9m-shop', owner: 'bob@example.com', access: 'domain' })
    expect(await accessOfHost('SHOP-WEB.example.com:443', deps())).toEqual({ sandbox: 'p9m-shop', owner: 'bob@example.com', access: 'public' })
  })
  it('an address of the sandbox whose app is not known: read the labels afresh', async () => {
    expect((await accessOfHost('shop-own.example.com', deps({ fresh: async () => ({ ...map, 'shop-own': 'owner' }) })))!.access).toBe('owner')
    expect((await accessOfHost('shop-new.example.com', deps({ fresh: async () => ({ ...map, 'shop-new': 'public' }) })))!.access).toBe('public')
  })
  // The cause of a leak found by the load test: frps had registered the public app, not yet the owner one
  it('still not known: closed (owner), never the level of the other apps', async () => {
    expect((await accessOfHost('shop-own.example.com', deps({ fresh: async () => map })))!.access).toBe('owner')
    expect((await accessOfHost('shop-own.example.com', deps({ accessMap: () => null, fresh: async () => null })))!.access).toBe('owner')
  })
  // primeSablierSession's request must pass to Sablier, or a sandbox with a non-public app never gets a session
  it("p9m's own Sablier probe address: public, unless an app has taken it", async () => {
    expect((await accessOfHost('shop-p9m-wake.example.com', deps()))!.access).toBe('public')
    expect((await accessOfHost('shop-p9m-wake.example.com', deps({ accessMap: () => ({ 'shop-p9m-wake': 'owner' }) })))!.access).toBe('owner')
  })
  it("an app's public paths come with its level; none remembered: none", async () => {
    expect(await accessOfHost('shop-dom.example.com', deps({ pathsMap: () => ({ 'shop-dom': ['/sw.js'] }) }))).toEqual({ sandbox: 'p9m-shop', owner: 'bob@example.com', access: 'domain', publicPaths: ['/sw.js'] })
    expect(await accessOfHost('shop-web.example.com', deps({ pathsMap: () => ({ 'shop-dom': ['/sw.js'] }) }))).toEqual({ sandbox: 'p9m-shop', owner: 'bob@example.com', access: 'public' })
  })
  it('not a sandbox host: null', async () => {
    expect(await accessOfHost('p9m.example.com', deps())).toBeNull()
  })
  it('sandboxAccess: the strictest of its apps; nothing known: null (unknown)', () => {
    expect(sandboxAccess(map)).toBe('domain')
    expect(sandboxAccess({ a: 'public' })).toBe('public')
    expect(sandboxAccess(null)).toBeNull()
    expect(sandboxAccess({})).toBeNull()
  })
})
