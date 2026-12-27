import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import type { IncomingMessage } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import yaml from 'js-yaml'
import { _resetTraefikAddresses, refreshTraefikAddresses, takeCertificate } from '../../services/clientAddress'
import { appsAsk, _resetAsked, certificatesAsked, consoleYaml, syncConsoleTls, turnOn, watchConsoleTls } from '../../services/consoleTls'
import { setLoginForTests } from '../../services/login/index'
import type { LoginApi } from '../../services/login/ops'

const CA = '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n'
const env = { HOST_DOMAIN: 'x.test' }
const parsed = (ca: string | null, required = false, e: NodeJS.ProcessEnv = env) => yaml.load(consoleYaml(ca, required, e)) as any

describe("the console's HTTPS router", () => {
  const others = {
    'p9m-hub': { rule: 'Host(`hub.x.test`)', entryPoints: ['websecure'], service: 'p9m@docker', tls: {} },
    'p9m-wake': { rule: 'HostRegexp(`.+`)', priority: 1, entryPoints: ['websecure'], service: 'p9m@docker', middlewares: ['wake-path@docker'], tls: {} },
  }
  it('without a CA: the hosts on HTTPS, and nothing is asked for', () => {
    expect(parsed(null)).toEqual({ http: { routers: { 'p9m-console': { rule: 'Host(`p9m.x.test`) || Host(`sbx.x.test`)', entryPoints: ['websecure'], service: 'p9m@docker', tls: {} }, ...others } } })
    expect(parsed(null, true)).toMatchObject(parsed(null))
    expect(parsed(null, true)).not.toHaveProperty('tls')
    expect(parsed(null, false, { ...env, UI_HOST: 'ui.x.test', USER_HOST: 'off' }).http.routers['p9m-console'].rule).toBe('Host(`ui.x.test`)')
  })
  it('with one: asks for its certificates, takes none for granted, and passes on what came', () => {
    const c = parsed(CA)
    expect(c.http.routers['p9m-console']).toMatchObject({ middlewares: ['p9m-client-certificate'], tls: {} })
    expect(c.http.middlewares).toEqual({ 'p9m-client-certificate': { passTLSClientCert: { pem: true } } })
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
      expect(Object.keys(u.http.middlewares)).toEqual(u.http.routers['p9m-registry'].middlewares)
    }
    expect(c.http.routers['p9m-hub']).toEqual({ ...others['p9m-hub'], middlewares: ['p9m-client-certificate'] })
    // The certificate first: the other one changes the path
    expect(c.http.routers['p9m-wake']).toEqual({ ...others['p9m-wake'], middlewares: ['p9m-client-certificate', 'wake-path@docker'] })
    expect(c.http.routers['p9m-console']).toEqual(parsed(CA).http.routers['p9m-console'])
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
    const loginSays = (ca: string | null | Error, required = false) => setLoginForTests({ call: async () => { if (ca instanceof Error) throw ca; return { required, ca, owner: null, sandbox: null } } } as unknown as LoginApi)
    beforeEach(() => { _resetAsked(); dir = fs.mkdtempSync(path.join(os.tmpdir(), 'console-tls-')); vi.stubEnv('TRAEFIK_DYNAMIC_DIR', dir); vi.stubEnv('HOST_DOMAIN', 'x.test') })
    afterEach(() => { vi.unstubAllEnvs(); setLoginForTests(null); _resetAsked() })

    it('has the CA once there is one; a login service that is down changes nothing that is there', async () => {
      loginSays(new Error('down'))
      expect(await syncConsoleTls()).toBe(false)
      expect(fs.readFileSync(file(), 'utf8')).toBe(consoleYaml(null, null))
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
      setLoginForTests({ call: async () => ({ required: on, ca: CA, owner: null, sandbox: null }) } as unknown as LoginApi)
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
