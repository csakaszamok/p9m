import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import type { IncomingMessage } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import yaml from 'js-yaml'
import { _resetTraefikAddresses, refreshTraefikAddresses, takeCertificate } from '../../services/clientAddress'
import { appsAsk, _resetAsked, certificatesAsked, clientCa, closedYaml, consoleYaml, strictCa, strictNow, syncConsoleTls, turnOn, watchConsoleTls } from '../../services/consoleTls'
import { setLoginForTests } from '../../services/login/index'
import type { LoginApi } from '../../services/login/ops'

const CA = '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n'
const env = { HOST_DOMAIN: 'x.test' }
const parsed = (ca: string | null, required: boolean | 'strict' = false, e: NodeJS.ProcessEnv = env) => yaml.load(consoleYaml(ca, required, e)) as any

describe("the console's HTTPS router", () => {
  const others = {
    'p9m-hub': { rule: 'Host(`hub.x.test`)', entryPoints: ['websecure'], service: 'p9m@docker', tls: {} },
    'p9m-wake': { rule: 'HostRegexp(`.+`)', priority: 1, entryPoints: ['websecure'], service: 'p9m@docker', middlewares: ['wake-path@docker'], tls: {} },
  }
  // Every route of the outer entrances needs it; from there nobody is from inside
  const door = { 'p9m-door': { headers: { customRequestHeaders: { 'X-P9m-Inside': '' } } } }
  const tcp = { routers: { 'p9m-tcp': { rule: 'HostSNIRegexp(`^[a-z0-9-]+-(tcp|docker)[.]x[.]test$`)', entryPoints: ['websecure'], service: 'p9m-tcp', tls: { passthrough: true } } },
    services: { 'p9m-tcp': { loadBalancer: { servers: [{ address: 'gateway.p9m.internal:4443' }] } } } }
  it('without a CA: the hosts on HTTPS, and nothing is asked for', () => {
    expect(parsed(null)).toEqual({ tcp, http: { middlewares: door, routers: { 'p9m-console': { rule: 'Host(`p9m.x.test`) || Host(`sbx.x.test`)', entryPoints: ['websecure'], service: 'p9m@docker', tls: {} }, ...others } } })
    expect(parsed(null, true)).toMatchObject(parsed(null))
    expect(parsed(null, true)).not.toHaveProperty('tls')
    expect(parsed(null, false, { ...env, APPS_DOMAIN: 'apps.y.test' }).tcp.routers['p9m-tcp'].rule).toContain('[.]apps[.]y[.]test$')
    expect(parsed(null, false, { ...env, UI_HOST: 'ui.x.test', USER_HOST: 'off' }).http.routers['p9m-console'].rule).toBe('Host(`ui.x.test`)')
  })
  it('with one: asks for its certificates, takes none for granted, and passes on what came', () => {
    const c = parsed(CA)
    expect(c.http.routers['p9m-console']).toMatchObject({ middlewares: ['p9m-client-certificate'], tls: {} })
    expect(c.tcp).toEqual(tcp)
    expect(c.http.middlewares).toEqual({ ...door, 'p9m-client-certificate': { passTLSClientCert: { pem: true } } })
    expect(c.tls).toEqual({ options: { default: { clientAuth: { clientAuthType: 'RequestClientCert', caFiles: [CA] } } } })
    // What the Hub's visitors and a sleeping sandbox's have is not passed on
    expect(c.http.routers).toMatchObject(others)
  })
  // A browser's connection to one address serves the others too: with other TLS options Traefik answers 421 there
  it('the TLS options are the same at every address, whoever asks', () => {
    for (const ca of [CA, null]) for (const required of [true, false, null]) for (const apps of [true, false]) {
      const c = yaml.load(consoleYaml(ca, required, env, apps)) as any
      for (const [name, r] of Object.entries<any>(c.http.routers)) expect(r.tls?.options, name).toBeUndefined()
      expect(Object.keys(c.tls?.options ?? {})).toEqual(ca ? ['default'] : [])
    }
  })
  it('with the switch on: every other host too', () => {
    const c = parsed(CA, true)
    expect(c.tls).toEqual(parsed(CA).tls)
    // The registry before the router of its labels, on port 80 too; /auth/app decides
    expect(c.http.routers['p9m-registry']).toEqual({ rule: 'Host(`registry.x.test`)', priority: 1000, entryPoints: ['web', 'websecure'], service: 'registry@docker', middlewares: ['p9m-client-certificate', 'p9m-registry-auth'] })
    expect(c.http.middlewares['p9m-registry-auth']).toEqual({ forwardAuth: { address: 'http://p9m-internal:3001/auth/app', trustForwardHeader: true } })
    expect(parsed(CA).http.routers).not.toHaveProperty('p9m-registry')
    // Not known whether it is on: /auth/app is asked all the same, and says
    for (const ca of [CA, null]) {
      const u = yaml.load(consoleYaml(ca, null, env)) as any
      expect(u.http.routers['p9m-registry'].middlewares).toEqual([...(ca ? ['p9m-client-certificate'] : []), 'p9m-registry-auth'])
      expect(Object.keys(u.http.middlewares)).toEqual(['p9m-door', ...u.http.routers['p9m-registry'].middlewares])
    }
    expect(c.http.routers['p9m-hub']).toEqual({ ...others['p9m-hub'], middlewares: ['p9m-client-certificate'] })
    // The certificate first: the other one changes the path
    expect(c.http.routers['p9m-wake']).toEqual({ ...others['p9m-wake'], middlewares: ['p9m-client-certificate', 'wake-path@docker'] })
    expect(c.http.routers['p9m-console']).toEqual(parsed(CA).http.routers['p9m-console'])
  })

  describe('strict', () => {
    const c = parsed(CA, 'strict'), on = parsed(CA, true)
    it('from outside: a certificate of the CA before anything else, on every host; the TCP addresses to p9m-gateway, which asks for it itself, no Docker address, and port 80 only sends on', () => {
      expect(c.tls.options.default).toEqual({ clientAuth: { clientAuthType: 'RequireAndVerifyClientCert', caFiles: [CA] } })
      expect(c.tcp).toEqual({ ...tcp, routers: { 'p9m-tcp': { ...tcp.routers['p9m-tcp'], rule: 'HostSNIRegexp(`^[a-z0-9-]+-tcp[.]x[.]test$`)' } } })
      const routers = Object.entries<any>(c.http.routers), outside = routers.filter(([, r]) => r.entryPoints.includes('websecure'))
      expect(Object.fromEntries(outside)).toEqual(on.http.routers)
      for (const [name, r] of outside) expect(r.tls?.options, name).toBeUndefined()
      expect(c.http.routers['p9m-to-https']).toEqual({ rule: 'PathPrefix(`/`) || HostRegexp(`.+`)', priority: 1_000_000_000, entryPoints: ['web'], service: 'noop@internal', middlewares: ['p9m-to-https'] })
      expect(c.http.middlewares['p9m-to-https']).toEqual({ redirectScheme: { scheme: 'https', permanent: false } })
      expect(parsed(CA, 'strict', { ...env, HTTPS_PORT: '8443' }).http.middlewares['p9m-to-https'].redirectScheme.port).toBe('8443')
      expect(c.http.middlewares['p9m-door']).toEqual(door['p9m-door'])
    })
    it('from inside: the console and the registry alone, asked and not demanded, and the web is told', () => {
      const inside = Object.fromEntries(Object.entries<any>(c.http.routers).filter(([, r]) => r.entryPoints.some((e: string) => e.startsWith('inside'))))
      expect(inside).toEqual({
        'p9m-inside-console': { rule: 'Host(`p9m.x.test`) || Host(`sbx.x.test`)', entryPoints: ['insidesecure'], service: 'p9m@docker', middlewares: ['p9m-client-certificate', 'p9m-from-inside'], tls: { options: 'p9m-inside' } },
        'p9m-inside-registry': { rule: 'Host(`registry.x.test`)', entryPoints: ['insidesecure'], service: 'registry@docker', middlewares: ['p9m-client-certificate', 'p9m-registry-auth'], tls: { options: 'p9m-inside' } },
      })
      expect(c.tls.options['p9m-inside']).toEqual({ clientAuth: { clientAuthType: 'RequestClientCert', caFiles: [CA] } })
      expect(c.http.middlewares['p9m-from-inside']).toEqual({ headers: { customRequestHeaders: { 'X-P9m-Inside': '1', Cookie: '' } } })
    })
    it('without a CA, it is lost: no door, so no route from outside works', () => {
      const closed = parsed(null, 'strict')
      expect(closed).toEqual(yaml.load(closedYaml(false)))
      expect(Object.keys(closed)).toEqual(['http'])
      expect(Object.keys(closed.http)).toEqual(['middlewares'])
      expect(closed.http.middlewares).not.toHaveProperty('p9m-door')
    })
  })

  describe('while an invitation is open', () => {
    const inviting = (ca: string | null, required: boolean | 'strict') => yaml.load(consoleYaml(ca, required, env, false, true)) as any
    it('strict: its address goes to p9m-invite as it is, asked for no certificate, over HTTP/1.1 alone; nothing else changes', () => {
      const c = inviting(CA, 'strict'), before = parsed(CA, 'strict')
      expect(c.tcp).toEqual({
        routers: { ...before.tcp.routers, 'p9m-invite': { rule: 'HostSNI(`invite.x.test`)', entryPoints: ['websecure'], service: 'p9m-invite', tls: { options: 'p9m-invite' } } },
        services: { ...before.tcp.services, 'p9m-invite': { loadBalancer: { serversTransport: 'p9m-invite', servers: [{ address: 'invite.p9m.internal:8080' }] } } },
        serversTransports: { 'p9m-invite': { proxyProtocol: { version: 1 } } },
      })
      const { 'p9m-invite': options, ...others } = c.tls.options
      expect([options, others]).toEqual([{ alpnProtocols: ['http/1.1'] }, before.tls.options])
      const { 'p9m-invite-page': page, ...routers } = c.http.routers
      expect([routers, c.http.middlewares]).toEqual([before.http.routers, before.http.middlewares])
      // No Host(): Traefik would take it before the TCP router. No TLS options of its own: 421 over a connection to another address
      expect(page).toEqual({ rule: 'HostRegexp(`^invite[.]x[.]test$`) && (PathPrefix(`/invite`) || PathPrefix(`/assets/`))', priority: 1000, entryPoints: ['websecure'], service: 'p9m@docker', middlewares: ['p9m-client-certificate'], tls: {} })
    })
    it('otherwise a link from strict, turned off meanwhile, leads to the console', () => {
      for (const [ca, required] of [[CA, false], [CA, true], [null, false]] as const) {
        const c = inviting(ca, required), before = parsed(ca, required), { 'p9m-invite-page': page, ...routers } = c.http.routers
        expect([{ ...c, http: { ...c.http, routers } }, page.service, page.middlewares]).toEqual([before, 'p9m@docker', ca ? ['p9m-client-certificate'] : undefined])
      }
      expect(inviting(null, 'strict')).toEqual(parsed(null, 'strict'))
    })
  })

  it('with an app that asks by itself: every other host too, but not the registry', () => {
    const c = yaml.load(consoleYaml(CA, false, env, true)) as any, on = parsed(CA, true)
    expect(c.tls).toEqual(on.tls)
    for (const r of ['p9m-hub', 'p9m-wake', 'p9m-console']) expect(c.http.routers[r]).toEqual(on.http.routers[r])
    expect(c.http.routers).not.toHaveProperty('p9m-registry')
    expect(yaml.load(consoleYaml(null, false, env, true))).toEqual(parsed(null))
  })

  describe('its file', () => {
    let dir: string
    const file = () => path.join(dir, 'console.yml')
    const loginSays = (ca: string | null | Error, required = false) => setLoginForTests({ call: async () => { if (ca instanceof Error) throw ca; return { required, strict: false, marked: false, ca, owner: null, sandbox: null } } } as unknown as LoginApi)
    beforeEach(() => { _resetAsked(); dir = fs.mkdtempSync(path.join(os.tmpdir(), 'console-tls-')); vi.stubEnv('TRAEFIK_DYNAMIC_DIR', dir); vi.stubEnv('HOST_DOMAIN', 'x.test') })
    afterEach(() => { vi.unstubAllEnvs(); setLoginForTests(null); _resetAsked() })

    it('has the CA once there is one; a login service that is down changes nothing that is there', async () => {
      loginSays(new Error('down'))
      expect(await syncConsoleTls()).toBe(false)
      // Not known whether it is strict: closed
      expect(fs.readFileSync(file(), 'utf8')).toBe(closedYaml(false))
      expect(await syncConsoleTls()).toBe(false)
      expect(fs.readFileSync(file(), 'utf8')).toBe(closedYaml(false))
      loginSays(CA)
      expect(await syncConsoleTls()).toBe(true)
      expect(fs.readFileSync(file(), 'utf8')).toBe(consoleYaml(CA))
      loginSays(new Error('down'))
      expect(await syncConsoleTls()).toBe(false)
      expect(fs.readFileSync(file(), 'utf8')).toBe(consoleYaml(CA))
      expect(fs.readdirSync(dir)).toEqual(['console.yml'])
    })

    it('the switch: as last heard; before that as the file has it, and without a file as if it were on', async () => {
      expect(certificatesAsked()).toBe(true)
      // Down at the first start: the file made meanwhile says nothing
      loginSays(new Error('down')); await syncConsoleTls()
      _resetAsked()   // and at the second one
      expect(certificatesAsked()).toBe(true)
      await syncConsoleTls()
      expect(certificatesAsked()).toBe(true)
      loginSays(CA); await syncConsoleTls()
      expect(certificatesAsked()).toBe(false)
      loginSays(CA, true); await syncConsoleTls()
      expect(certificatesAsked()).toBe(true)
      loginSays(new Error('down')); await syncConsoleTls()
      expect(certificatesAsked()).toBe(true)
      _resetAsked()   // a restart
      expect(certificatesAsked()).toBe(true)
      fs.writeFileSync(file(), consoleYaml(CA))
      expect(certificatesAsked()).toBe(false)
      // An earlier version's: it says nothing of the switch
      fs.writeFileSync(file(), consoleYaml(CA, null))
      expect(certificatesAsked()).toBe(true)
    })
    it('goes on: counts as on meanwhile, also after a crash half-way, and as p9m-login says afterwards', async () => {
      let on = false
      setLoginForTests({ call: async () => ({ required: on, strict: false, marked: false, ca: CA, owner: null, sandbox: null }) } as unknown as LoginApi)
      await syncConsoleTls()
      expect(certificatesAsked()).toBe(false)
      let end = (_: boolean) => {}
      const turning = turnOn(() => new Promise<string>(r => { end = ok => { on = ok; r('done') } }))
      const poll = syncConsoleTls()   // waits for its turn
      await vi.waitFor(() => expect(certificatesAsked()).toBe(true))
      _resetAsked()
      expect(certificatesAsked()).toBe(true)
      end(true)
      expect(await turning).toBe('done'); await poll
      expect(certificatesAsked()).toBe(true)
      expect(fs.readFileSync(file(), 'utf8')).toBe(consoleYaml(CA, true))
      // Refused: as before
      on = false; await syncConsoleTls()
      await expect(turnOn(async () => { throw new Error('refused') })).rejects.toThrow('refused')
      expect(certificatesAsked()).toBe(false)
      expect(fs.readFileSync(file(), 'utf8')).toBe(consoleYaml(CA))
    })
    it('an app that asks by itself: written at once, kept over a restart until it was looked, and off with the last one', async () => {
      loginSays(CA); await syncConsoleTls()
      const has = (apps: boolean) => vi.waitFor(() => expect(fs.readFileSync(file(), 'utf8')).toBe(consoleYaml(CA, false, process.env, apps)))
      appsAsk(true); await has(true)
      expect(certificatesAsked()).toBe(false)
      _resetAsked()
      await syncConsoleTls(); await has(true)
      appsAsk(false); await syncConsoleTls(); await has(false)
    })
    describe('strict', () => {
      const text = () => fs.readFileSync(file(), 'utf8')
      /** p9m-login: what it has written down, and what it was told */
      const service = (s: { required: boolean; strict: boolean; marked: boolean; ca: string | null }) => {
        const calls: string[] = []
        setLoginForTests({ call: async (op: string) => {
          calls.push(op)
          if (op === 'certificates.wasStrict') { if (!s.marked) Object.assign(s, { required: true, strict: true, marked: true }); return null }
          return { ...s, owner: null, sandbox: null }
        } } as unknown as LoginApi)
        return { s, calls }
      }
      let error: ReturnType<typeof vi.spyOn>
      beforeEach(() => { error = vi.spyOn(console, 'error').mockImplementation(() => {}) })
      afterEach(() => error.mockRestore())

      it('is as p9m-login says, over a restart without it too', async () => {
        const { s } = service({ required: true, strict: true, marked: true, ca: CA })
        // Nothing heard, and no file: it may be
        expect([strictNow(), strictCa(), clientCa()]).toEqual([true, null, null])
        await syncConsoleTls()
        expect(clientCa()).toBe(CA)
        expect([strictNow(), strictCa(), certificatesAsked(), text()]).toEqual([true, CA, true, consoleYaml(CA, 'strict')])
        _resetAsked(); loginSays(new Error('down')); await syncConsoleTls()
        expect([strictNow(), certificatesAsked(), text()]).toEqual([true, true, consoleYaml(CA, 'strict')])
        service({ ...s, required: false, strict: false }); await syncConsoleTls()
        expect([strictNow(), strictCa(), clientCa(), text()]).toEqual([false, null, CA, consoleYaml(CA)])
        _resetAsked()
        expect(strictNow()).toBe(false)
      })
      it('certificates.json lost: closed; the whole folder lost, or one from before in its place: p9m-login is told, and it stays closed', async () => {
        service({ required: true, strict: true, marked: true, ca: null }); await syncConsoleTls()
        expect([strictNow(), certificatesAsked(), text()]).toEqual([true, true, closedYaml(true)])
        for (const was of [closedYaml(true), consoleYaml(CA, 'strict')]) for (const ca of [null, CA]) {
          _resetAsked(); fs.writeFileSync(file(), was)
          const { s, calls } = service({ required: false, strict: false, marked: false, ca })
          await syncConsoleTls()
          expect(calls).toEqual(['certificates.check', 'certificates.wasStrict', 'certificates.check'])
          expect([strictNow(), certificatesAsked(), text()]).toEqual([true, true, consoleYaml(ca, 'strict')])
          // Off at the server: p9m-login writes that down
          Object.assign(s, { required: false, strict: false }); await syncConsoleTls()
          expect([strictNow(), text()]).toEqual([false, consoleYaml(ca)])
        }
      })
      it('p9m-login ends before it could be told: the file stays as it is', async () => {
        fs.writeFileSync(file(), consoleYaml(CA, 'strict'))
        setLoginForTests({ call: async (op: string) => { if (op === 'certificates.wasStrict') throw new Error('down'); return { required: false, strict: false, marked: false, ca: null } } } as unknown as LoginApi)
        expect(await syncConsoleTls()).toBe(false)
        expect([strictNow(), certificatesAsked(), text()]).toEqual([true, true, consoleYaml(CA, 'strict')])
      })
      it('the file missing or broken: written anew; without p9m-login closed, or as it is', async () => {
        const { s } = service({ required: true, strict: true, marked: true, ca: CA })
        for (const bad of [null, '', 'http: [', closedYaml(false)]) {
          if (bad === null) fs.rmSync(file(), { force: true }); else fs.writeFileSync(file(), bad)
          await syncConsoleTls()
          expect(text()).toBe(consoleYaml(s.ca, 'strict'))
        }
        loginSays(new Error('down'))
        fs.rmSync(file()); await syncConsoleTls()
        expect(text()).toBe(closedYaml(false))
        // No door in it, so Traefik has no route either
        for (const bad of ['', 'http: [', 'null', 'http: {}']) { fs.writeFileSync(file(), bad); await syncConsoleTls(); expect(text()).toBe(bad) }
      })
      it("an earlier version's file gets the door while p9m-login does not answer, and says what it said", async () => {
        loginSays(new Error('down'))
        const before = (t: string) => t.replace(/ {4}p9m-door:\n.*\n.*\n/, '').replace(/^tcp:\n(?: .*\n)+/m, '')
        const all: [string | null, boolean | null, boolean][] = [[null, false, false], [CA, false, false], [CA, false, true], [CA, true, false], [CA, null, false], [null, null, false]]
        for (const [ca, required, apps] of all) {
          const now = consoleYaml(ca, required, process.env, apps)
          expect(before(now)).not.toMatch(/p9m-door|p9m-tcp/)
          fs.writeFileSync(file(), before(now)); await syncConsoleTls()
          expect(text()).toBe(required === true ? consoleYaml(ca, null) : now)
        }
      })
    })
    it('is asked for again and again', async () => {
      vi.useFakeTimers()
      try {
        loginSays(new Error('down'))
        await watchConsoleTls()
        loginSays(CA)
        await vi.advanceTimersByTimeAsync(5_000)
        expect(fs.readFileSync(file(), 'utf8')).toBe(consoleYaml(CA))
        loginSays(CA, true)
        await vi.advanceTimersByTimeAsync(5_000)
        expect(fs.readFileSync(file(), 'utf8')).toBe(consoleYaml(CA, true))
      } finally { vi.clearAllTimers(); vi.useRealTimers() }
    })
  })
})

describe("the certificate's header", () => {
  const req = (remoteAddress: string | undefined, sent?: string) => ({ headers: { host: 'x', ...(sent === undefined ? {} : { 'x-forwarded-tls-client-cert': sent }) }, socket: { remoteAddress } }) as unknown as IncomingMessage
  const take = async (r: IncomingMessage) => { const got = await takeCertificate(r); expect(r.headers).toEqual({ host: 'x' }); return got }
  afterEach(() => _resetTraefikAddresses())

  it('counts from Traefik alone, and is taken off whoever sent it', async () => {
    _resetTraefikAddresses(async () => ['10.0.0.5'])
    await refreshTraefikAddresses()
    expect(await take(req('10.0.0.5', 'MII'))).toBe('MII')
    expect(await take(req('::ffff:10.0.0.5', 'MII'))).toBe('MII')
    for (const peer of ['10.0.0.6', '127.0.0.1', '203.0.113.9', undefined]) expect(await take(req(peer, 'MII')), peer).toBeUndefined()
    expect(await take(req('10.0.0.5'))).toBeUndefined()
    expect(await take(req('10.0.0.5', ''))).toBeUndefined()
  })
  it('while Traefik is not known: asks for its address first, and believes nobody when there is none', async () => {
    _resetTraefikAddresses(async () => ['10.0.0.5'])
    expect(await take(req('10.0.0.5', 'MII'))).toBe('MII')
    _resetTraefikAddresses(async () => { throw new Error('no such name') })
    expect(await take(req('10.0.0.5', 'MII'))).toBeUndefined()
  })
})
