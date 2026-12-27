import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import type { IncomingMessage } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import yaml from 'js-yaml'
import { _resetTraefikAddresses, refreshTraefikAddresses, takeCertificate } from '../../services/clientAddress'
import { consoleYaml, syncConsoleTls, watchConsoleTls } from '../../services/consoleTls'
import { setLoginForTests } from '../../services/login/index'
import type { LoginApi } from '../../services/login/ops'

const CA = '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n'
const env = { HOST_DOMAIN: 'x.test' }
const parsed = (ca: string | null, e: NodeJS.ProcessEnv = env) => yaml.load(consoleYaml(ca, e)) as any

describe("the console's HTTPS router", () => {
  it('without a CA: the two hosts on HTTPS, and nothing is asked for', () => {
    expect(parsed(null)).toEqual({ http: { routers: { 'p9m-console': { rule: 'Host(`p9m.x.test`) || Host(`sbx.x.test`)', entryPoints: ['websecure'], service: 'p9m@docker', tls: {} } } } })
    expect(parsed(null, { ...env, UI_HOST: 'ui.x.test', USER_HOST: 'off' }).http.routers['p9m-console'].rule).toBe('Host(`ui.x.test`)')
  })
  it('with one: asks for its certificates, takes none for granted, and passes on what came', () => {
    const c = parsed(CA)
    expect(c.http.routers['p9m-console']).toMatchObject({ middlewares: ['p9m-client-certificate'], tls: { options: 'p9m-console' } })
    expect(c.http.middlewares).toEqual({ 'p9m-client-certificate': { passTLSClientCert: { pem: true } } })
    expect(c.tls.options['p9m-console'].clientAuth).toEqual({ clientAuthType: 'RequestClientCert', caFiles: [CA] })
  })

  describe('its file', () => {
    let dir: string
    const file = () => path.join(dir, 'console.yml')
    const loginSays = (ca: string | null | Error) => setLoginForTests({ call: async () => { if (ca instanceof Error) throw ca; return { required: false, ca, owner: null } } } as unknown as LoginApi)
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'console-tls-')); vi.stubEnv('TRAEFIK_DYNAMIC_DIR', dir); vi.stubEnv('HOST_DOMAIN', 'x.test') })
    afterEach(() => { vi.unstubAllEnvs(); setLoginForTests(null) })

    it('has the CA once there is one; a login service that is down changes nothing that is there', async () => {
      loginSays(new Error('down'))
      expect(await syncConsoleTls()).toBe(false)
      expect(fs.readFileSync(file(), 'utf8')).toBe(consoleYaml(null))
      loginSays(CA)
      expect(await syncConsoleTls()).toBe(true)
      expect(fs.readFileSync(file(), 'utf8')).toBe(consoleYaml(CA))
      loginSays(new Error('down'))
      expect(await syncConsoleTls()).toBe(false)
      expect(fs.readFileSync(file(), 'utf8')).toBe(consoleYaml(CA))
      expect(fs.readdirSync(dir)).toEqual(['console.yml'])
    })

    it('is tried again until the login service answers', async () => {
      vi.useFakeTimers()
      try {
        loginSays(new Error('down'))
        await watchConsoleTls()
        loginSays(CA)
        await vi.advanceTimersByTimeAsync(5_000)
        expect(fs.readFileSync(file(), 'utf8')).toBe(consoleYaml(CA))
        expect(vi.getTimerCount()).toBe(0)
      } finally { vi.useRealTimers() }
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
