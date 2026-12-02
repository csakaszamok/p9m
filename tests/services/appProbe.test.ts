import { describe, it, expect, vi, beforeEach } from 'vitest'
import http from 'http'
import net from 'net'
import { probeHttp, appStatuses, forgetAppStatuses } from '../../services/appProbe'

const listen = (server: http.Server | net.Server) => new Promise<number>(r => server.listen(0, '127.0.0.1', () => r((server.address() as net.AddressInfo).port)))

describe('probeHttp', () => {
  it('any HTTP answer counts, a 404 too', async () => {
    const s = http.createServer((_q, r) => { r.statusCode = 404; r.end('nope') })
    const port = await listen(s)
    expect(await probeHttp('127.0.0.1', port)).toBe(true)
    s.close()
  })

  it('a refused connection, a silent one (timeout) and a non-HTTP answer do not', async () => {
    const closed = net.createServer(); const p = await listen(closed); closed.close()
    expect(await probeHttp('127.0.0.1', p)).toBe(false)
    const silent = net.createServer(() => {}); const sp = await listen(silent)
    const t0 = Date.now()
    expect(await probeHttp('127.0.0.1', sp, 200)).toBe(false)
    expect(Date.now() - t0).toBeLessThan(1500)
    silent.close()
    const junk = net.createServer(c => c.end('SSH-2.0-OpenSSH\r\n')); const jp = await listen(junk)
    expect(await probeHttp('127.0.0.1', jp)).toBe(false)
    junk.close()
  })
})

describe('probeHttp, a trickling app', () => {
  // An idle timeout resets on every byte: an app sending its headers one byte at a time must not hold the panel
  it('gives up after the timeout in all, not per byte', async () => {
    const s = net.createServer(c => { c.write('HTTP/1.1 200 OK\r\nX-Slow: '); const t = setInterval(() => c.write('a'), 50); c.on('close', () => clearInterval(t)); c.on('error', () => clearInterval(t)) })
    const port = await listen(s)
    const t0 = Date.now()
    expect(await probeHttp('127.0.0.1', port, 300)).toBe(false)
    expect(Date.now() - t0).toBeLessThan(1000)
    s.close()
  })
})

describe('appStatuses', () => {
  beforeEach(() => forgetAppStatuses())
  it('probes each link on the sandbox host and remembers it for 10 s', async () => {
    let t = 0
    const probe = vi.fn(async (_h: string, port: number) => port === 8080)
    const links = [{ url: 'shop-inner-web-port8080.lvh.me', port: 8080, service: 'web', access: 'public' as const }, { url: 'shop-inner-hermes-port9119.lvh.me', port: 9119, service: 'hermes', access: 'public' as const }]
    expect(await appStatuses('p9m-shop', links, { probe, now: () => t })).toEqual([
      { url: 'shop-inner-web-port8080.lvh.me', port: 8080, service: 'web', answers: true, access: 'public' },
      { url: 'shop-inner-hermes-port9119.lvh.me', port: 9119, service: 'hermes', answers: false, access: 'public' },
    ])
    expect(probe.mock.calls).toEqual([['p9m-shop', 8080], ['p9m-shop', 9119]])
    t = 9_000; await appStatuses('p9m-shop', links, { probe, now: () => t })
    expect(probe).toHaveBeenCalledTimes(2)
    t = 10_500; await appStatuses('p9m-shop', links, { probe, now: () => t })
    expect(probe).toHaveBeenCalledTimes(4)
  })
  it('app names changed: the new short address at once, not after the 10 s', async () => {
    vi.stubEnv('HOST_DOMAIN', 'lvh.me')
    let grants: string[] = []
    const links = [{ url: 'shop-aaa.lvh.me', port: 80, service: 'web', access: 'owner' as const, subdomain: 'aaa' }]
    const ask = () => appStatuses('p9m-shop', links, { probe: async () => true, now: () => 0, grants: () => grants })
    expect((await ask())[0].also).toBeUndefined()
    grants = ['aaa']
    expect((await ask())[0].also).toEqual(['aaa.lvh.me'])
    vi.unstubAllEnvs()
  })
})

describe('appStatuses: app access', () => {
  it("keeps each link's access (and an invalid label's mark)", async () => {
    const { appStatuses, forgetAppStatuses } = await import('../../services/appProbe')
    forgetAppStatuses()
    const out = await appStatuses('p9m-acc', [
      { url: 'a.lvh.me', port: 1, service: 'a', access: 'owner' as const, access_invalid: true as const },
      { url: 'b.lvh.me', port: 2, service: 'b', access: 'public' as const },
    ], { probe: async () => true, now: () => 1 })
    expect(out.map(o => [o.access, o.access_invalid ?? false])).toEqual([['owner', true], ['public', false]])
  })

  it('keeps p9m.allow and its marks; an invited app without the Hub is marked', async () => {
    const { appStatuses, forgetAppStatuses } = await import('../../services/appProbe')
    const links = [
      { url: 'a.lvh.me', port: 1, service: 'a', access: 'invited' as const, allow: ['anna@customer.com'] },
      { url: 'b.lvh.me', port: 2, service: 'b', access: 'invited' as const, allow_invalid: true as const },
      { url: 'c.lvh.me', port: 3, service: 'c', access: 'domain' as const, allow_ignored: true as const },
    ]
    vi.stubEnv('HUB_ENABLED', 'true')
    forgetAppStatuses()
    const on = await appStatuses('p9m-allow', links, { probe: async () => true, now: () => 1 })
    expect(on.map(o => [o.allow, o.allow_invalid, o.allow_ignored, o.invited_needs_hub])).toEqual([
      [['anna@customer.com'], undefined, undefined, undefined], [undefined, true, undefined, undefined], [undefined, undefined, true, undefined]])
    vi.stubEnv('HUB_ENABLED', 'false')
    forgetAppStatuses()
    const off = await appStatuses('p9m-allow', links, { probe: async () => true, now: () => 1 })
    expect(off.map(o => o.invited_needs_hub)).toEqual([true, true, undefined])
    vi.unstubAllEnvs()
  })

  it('also: the short addresses its granted names give it', async () => {
    const { alsoHosts } = await import('../../services/appNames')
    expect(alsoHosts({ subdomain: 'aaa' }, ['aaa'], { HOST_DOMAIN: 'example.com' } as NodeJS.ProcessEnv)).toEqual(['aaa.example.com'])
    expect(alsoHosts({ subdomain: 'aaa-api' }, ['aaa-*'], { HOST_DOMAIN: 'example.com' } as NodeJS.ProcessEnv)).toEqual(['aaa-api.example.com'])
    expect(alsoHosts({ subdomain: 'bbb' }, ['aaa'], { HOST_DOMAIN: 'example.com' } as NodeJS.ProcessEnv)).toEqual([])
    expect(alsoHosts({}, ['aaa'], { HOST_DOMAIN: 'example.com' } as NodeJS.ProcessEnv)).toEqual([])
  })

  it("keeps each link's compose project", async () => {
    const { appStatuses, forgetAppStatuses } = await import('../../services/appProbe')
    forgetAppStatuses()
    const out = await appStatuses('p9m-proj', [
      { url: 'a.lvh.me', port: 1, service: 'web', project: 'first', access: 'public' as const },
      { url: 'b.lvh.me', port: 2, service: 'web', access: 'public' as const },
    ], { probe: async () => true, now: () => 1 })
    expect(out.map(o => o.project ?? null)).toEqual(['first', null])
  })
})

