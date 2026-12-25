import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-egress-settings-'))
const file = path.join(root, 'data', 'egress.json')
vi.stubEnv('SANDBOXES_DIR', path.join(root, 'sandboxes'))
vi.stubEnv('EGRESS_SETTINGS_FILE', file)
vi.stubEnv('SANDBOX_SUBNET_POOL', '10.213.0.0/16')
vi.stubEnv('EGRESS_NET', '10.214')
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

// Purgatorium's own container: on traefik-net and egress-net (and loopback, and an IPv6 address that never counts)
vi.spyOn(os, 'networkInterfaces').mockReturnValue({
  lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }],
  eth0: [
    { address: '172.19.0.5', netmask: '255.255.0.0', family: 'IPv4', mac: '02:42:ac:13:00:05', internal: false, cidr: '172.19.0.5/16' },
    { address: 'fe80::1', netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', mac: '02:42:ac:13:00:05', internal: false, cidr: 'fe80::1/64', scopeid: 1 },
  ],
  eth1: [{ address: '10.214.0.2', netmask: '255.255.0.0', family: 'IPv4', mac: '02:42:0a:d6:00:02', internal: false, cidr: '10.214.0.2/16' }],
})

const { settings, settingsProblem, writeSettings, policyOf, BASE_LIST, _resetSettingsForTests } = await import('../../../services/egress/settings')
const { writeState } = await import('../../../services/executor/egressFiles')
const { forgetSandboxDir } = await import('../../../services/sandboxPaths')
const { METADATA_RANGE, parseTarget } = await import('../../../services/egress/addresses')
const { decide } = await import('../../../services/egress/decide')

const FIXED = [METADATA_RANGE, '10.213.0.0/16', '10.214.0.0/16', '172.19.0.0/16']
const sbx = path.join(root, 'sandboxes', 'admin', 'p9m-a')
const valid = { base: ['example.com'], never: ['evil.com'], newMode: 'block' as const, ownersMayMonitor: true }

beforeEach(() => {
  fs.rmSync(path.join(root, 'data'), { recursive: true, force: true })
  _resetSettingsForTests()
  fs.rmSync(path.join(root, 'sandboxes'), { recursive: true, force: true })
  fs.mkdirSync(sbx, { recursive: true })
  fs.writeFileSync(path.join(sbx, 'docker-compose.yml'), 'services: {}\n')
  forgetSandboxDir()
})

describe('BASE_LIST', () => {
  it('holds the package servers, GitHub and Claude Code, each a valid entry', () => {
    for (const h of ['registry.npmjs.org', 'pypi.org', 'github.com:22', '*.githubusercontent.com', 'api.anthropic.com']) expect(BASE_LIST).toContain(h)
    for (const h of BASE_LIST) expect(parseTarget(h), h).not.toBeNull()
  })
  it('holds both names of Alpine\'s package server: the older images use dl-cdn, 3.25 uses cdn', () => {
    for (const h of ['dl-cdn.alpinelinux.org', 'cdn.alpinelinux.org']) expect(BASE_LIST).toContain(h)
  })
})

describe('settings', () => {
  it('defaults without a file', () => {
    expect(settings()).toEqual({ base: BASE_LIST, never: [], newMode: 'block', ownersMayMonitor: true })
  })
  it('round trip', () => {
    writeSettings(valid)
    expect(settings()).toEqual(valid)
  })
  it('a damaged file: the settings read last stay in force, marked damaged, with a log line; saving repairs it', () => {
    writeSettings({ ...valid, ownersMayMonitor: false })
    expect(settings()).toEqual({ ...valid, ownersMayMonitor: false })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const texts = ['not json', JSON.stringify({ ...valid, newMode: 'open' }), JSON.stringify({ ...valid, never: ['2001:db8::1'] }),
      JSON.stringify({ ...valid, never: ['evil.com:443'] }), JSON.stringify({ ...valid, base: ['a b'] }), JSON.stringify({ ...valid, base: 'x' }),
      JSON.stringify({ ...valid, never: [], ownersMayMonitor: true })]
    for (const [i, text] of texts.slice(0, -1).entries()) {
      fs.writeFileSync(file, text + ' '.repeat(i)) // a new size each time: never the one read before
      expect(settings(), text).toEqual({ ...valid, ownersMayMonitor: false, damaged: true })
      expect(settingsProblem(), text).toMatch(/damaged.*the settings read last are in force/)
      expect(policyOf('p9m-a').never, text).toContain('evil.com')
    }
    // Said once: it stayed damaged all along
    expect(log).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith(expect.stringContaining('egress.json'))
    log.mockRestore()
    writeSettings(valid)
    expect(settings()).toEqual(valid)
    expect(settingsProblem()).toBeNull()
  })
  it('a file removed after it was read: what was read stays in force, said missing; a fresh install has the defaults', () => {
    writeSettings({ ...valid, ownersMayMonitor: false })
    expect(settings()).toEqual({ ...valid, ownersMayMonitor: false })
    fs.rmSync(file)
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(settings()).toEqual({ ...valid, ownersMayMonitor: false, damaged: true })
    expect(settingsProblem()).toMatch(/missing.*the settings read last are in force/)
    expect(policyOf('p9m-a').never).toContain('evil.com')
    expect(log).toHaveBeenCalledWith(expect.stringContaining('missing'))
    log.mockRestore()
    _resetSettingsForTests()
    expect(settings()).toEqual({ base: BASE_LIST, never: [], newMode: 'block', ownersMayMonitor: true })
    expect(settingsProblem()).toBeNull()
  })
  describe('a file that goes away', () => {
    const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => {})
    const damage = () => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'not json') }
    const closed = { base: [], never: [], newMode: 'block', ownersMayMonitor: false, damaged: true }
    it('damaged when first read, then deleted: it stays closed, never the defaults; a valid save opens it', () => {
      const log = quiet()
      damage()
      expect(settings()).toEqual(closed)
      fs.rmSync(file)
      expect(settings()).toEqual(closed)
      expect(settingsProblem()).toMatch(/missing, after having been damaged.*every connection of every sandbox is refused/)
      expect(policyOf('p9m-a').never).toEqual(['0.0.0.0/0'])
      log.mockRestore()
      writeSettings(valid)
      expect(settings()).toEqual(valid)
      expect(settingsProblem()).toBeNull()
    })
    it('no file, then saved, then deleted: what was saved stays, said missing', () => {
      const log = quiet()
      expect(settings()).toEqual({ base: BASE_LIST, never: [], newMode: 'block', ownersMayMonitor: true })
      writeSettings(valid)
      fs.rmSync(file)
      expect(settings()).toEqual({ ...valid, damaged: true })
      expect(settingsProblem()).toMatch(/are missing: the settings read last are in force/)
      log.mockRestore()
    })
    it('damaged after a good read, then deleted: what was read stays', () => {
      const log = quiet()
      writeSettings(valid)
      expect(settings()).toEqual(valid)
      damage()
      expect(settings()).toEqual({ ...valid, damaged: true })
      fs.rmSync(file)
      expect(settings()).toEqual({ ...valid, damaged: true })
      expect(policyOf('p9m-a').never).toContain('evil.com')
      log.mockRestore()
    })
    it('a file that cannot be looked at (EACCES, EIO) at the first read: closed, never the defaults', () => {
      const log = quiet()
      const stat = fs.statSync
      const spy = vi.spyOn(fs, 'statSync').mockImplementation(((p: fs.PathLike, o?: fs.StatSyncOptions) => {
        if (String(p) === file) throw Object.assign(new Error(`EACCES: permission denied, stat '${file}'`), { code: 'EACCES' })
        return stat(p, o)
      }) as typeof fs.statSync)
      try {
        expect(settings()).toEqual(closed)
        expect(settingsProblem()).toMatch(/damaged \(EACCES.*every connection of every sandbox is refused/)
      } finally { spy.mockRestore(); log.mockRestore() }
    })
    it('a fresh install (no file, none seen): the defaults, no problem', () => {
      expect(settings()).toEqual({ base: BASE_LIST, never: [], newMode: 'block', ownersMayMonitor: true })
      expect(settingsProblem()).toBeNull()
    })
    it('a line in the log once per change of state, also when it goes back and forth', () => {
      writeSettings(valid)
      expect(settings()).toEqual(valid)
      const log = quiet()
      for (let i = 0; i < 3; i++) {
        fs.rmSync(file, { force: true })
        settings()
        fs.writeFileSync(file, 'not json' + ' '.repeat(i))
        settings()
      }
      // missing, damaged, missing, damaged...: each a change of state
      expect(log).toHaveBeenCalledTimes(6)
      log.mockClear()
      for (let i = 0; i < 3; i++) { fs.writeFileSync(file, 'not json' + ' '.repeat(i + 5)); settings() }
      expect(log).not.toHaveBeenCalled()
      log.mockRestore()
    })
  })
  it('a start with a damaged file: every sandbox is refused everything until it is saved', async () => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, 'not json')
    vi.resetModules()
    const fresh = await import('../../../services/egress/settings')
    const { decide: decideFresh, neverBroken } = await import('../../../services/egress/decide')
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    writeState('p9m-a', { mode: 'monitor', baseList: true, gateway: true, entries: [] })
    expect(fresh.settings()).toEqual({ base: [], never: [], newMode: 'block', ownersMayMonitor: false, damaged: true })
    expect(fresh.settingsProblem()).toMatch(/every connection of every sandbox is refused/)
    expect(neverBroken(fresh.policyOf('p9m-a').never)).toBe(true)
    expect(decideFresh({ ip: '93.184.216.34', port: 443, names: [] }, fresh.policyOf('p9m-a'), new Date())).toMatchObject({ pass: false })
    log.mockRestore()
    fresh.writeSettings(valid)
    expect(fresh.settingsProblem()).toBeNull()
    expect(fresh.policyOf('p9m-a').mode).toBe('monitor')
  })
  it('refuses to write a never or base entry that is not one, naming it', () => {
    expect(() => writeSettings({ ...valid, never: ['2001:db8::1'] })).toThrow(/2001:db8::1/)
    expect(() => writeSettings({ ...valid, never: ['evil.com:443'] })).toThrow(/evil\.com:443/)
    expect(() => writeSettings({ ...valid, never: ['0.0.0.0/0'] })).toThrow(/0\.0\.0\.0\/0/)
    expect(() => writeSettings({ ...valid, base: ['a b'] })).toThrow(/a b/)
    expect(() => writeSettings({ ...valid, base: Array.from({ length: 1001 }, (_, i) => `h${i}.com`) })).toThrow()
    expect(() => writeSettings({ ...valid, newMode: 'open' as 'block' })).toThrow()
    expect(fs.existsSync(file)).toBe(false)
  })
})

describe('policyOf', () => {
  it('the fixed never ranges are there whatever the file says', () => {
    expect(policyOf('p9m-a').never).toEqual(expect.arrayContaining(FIXED))
    writeSettings({ ...valid, never: [] })
    expect(policyOf('p9m-a').never).toEqual(expect.arrayContaining(FIXED))
    fs.writeFileSync(file, 'damaged')
    vi.spyOn(console, 'error').mockImplementationOnce(() => {})
    expect(policyOf('p9m-a').never).toEqual(expect.arrayContaining(FIXED))
  })
  it('holds only entries decide can read: IPv4 ranges and names, no IPv6, no port', () => {
    writeSettings(valid)
    const never = policyOf('p9m-a').never
    expect(never).toContain('evil.com')
    for (const n of never) expect(n.includes(':') || parseTarget(n) === null, n).toBe(false)
  })
  it('a sandbox without a file: block, nothing allowed', () => {
    expect(policyOf('p9m-a')).toMatchObject({ mode: 'block', privateOpen: false, entries: [], base: [] })
  })
  it('state and settings together; the base list only when the sandbox has it on', () => {
    writeSettings(valid)
    const entries = [{ host: 'one.com', by: 'a', role: 'user' as const, at: '2026-12-01T00:00:00.000Z' }]
    writeState('p9m-a', { mode: 'monitor', privateOpen: true, baseList: true, gateway: true, entries })
    expect(policyOf('p9m-a', ['203.0.113.7'])).toMatchObject({ mode: 'monitor', privateOpen: true, entries, base: [{ host: 'example.com' }], hostRanges: ['203.0.113.7'] })
    writeState('p9m-a', { mode: 'block', baseList: false, gateway: true, entries })
    expect(policyOf('p9m-a').base).toEqual([])
  })
  it('host addresses: only IPv4 addresses and ranges are kept', () => {
    expect(policyOf('p9m-a', ['203.0.113.7', '2001:db8::1', 'junk', '0.0.0.0/0']).hostRanges).toEqual(['203.0.113.7'])
  })
  it('the host\'s addresses from HOST_ADDRESSES, with the caller\'s; a bad one left out and logged once', () => {
    vi.stubEnv('HOST_ADDRESSES', ' 203.0.113.7, 198.51.100.0/24,junk, 2001:db8::1 ,1.2.3.4:80,')
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(policyOf('p9m-a').hostRanges).toEqual(['203.0.113.7', '198.51.100.0/24'])
    expect(policyOf('p9m-a', ['192.0.2.9']).hostRanges).toEqual(['203.0.113.7', '198.51.100.0/24', '192.0.2.9'])
    expect(log).toHaveBeenCalledTimes(3)
    log.mockRestore()
    vi.stubEnv('HOST_ADDRESSES', '')
  })
  it('decide refuses a host address by policyOf alone, whatever the owner\'s entry', () => {
    vi.stubEnv('HOST_ADDRESSES', '203.0.113.7')
    writeState('p9m-a', { mode: 'block', baseList: false, gateway: true, entries: [{ host: '203.0.113.7', by: 'a', role: 'user', at: '2026-12-01T00:00:00.000Z' }] })
    expect(decide({ ip: '203.0.113.7', port: 443, names: [] }, policyOf('p9m-a'), new Date())).toEqual({ pass: false, reason: 'private' })
    vi.stubEnv('HOST_ADDRESSES', '')
  })
  it('hands out nothing a caller could change in its cache', () => {
    writeSettings(valid)
    writeState('p9m-a', { mode: 'block', baseList: true, gateway: true, entries: [{ host: 'one.com', by: 'a', role: 'user', at: '2026-12-01T00:00:00.000Z' }] })
    const p = policyOf('p9m-a')
    expect(() => p.entries.push(p.entries[0])).toThrow()
    expect(() => { p.entries[0].host = 'evil.com' }).toThrow()
    expect(() => p.base.push({ host: 'evil.com' })).toThrow()
    expect(() => { p.base[0].host = 'evil.com' }).toThrow()
    expect(policyOf('p9m-a').entries[0].host).toBe('one.com')
  })
  it.runIf(process.platform !== 'win32')('writes data/egress.json 0600', () => {
    writeSettings(valid)
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
  })
  it('a bad EGRESS_NET refuses everything rather than throw, and says so once', () => {
    vi.stubEnv('EGRESS_NET', 'nonsense')
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const p = policyOf('p9m-a')
    policyOf('p9m-a')
    vi.stubEnv('EGRESS_NET', '10.214')
    expect(log).toHaveBeenCalledTimes(1)
    log.mockRestore()
    expect(p.never.some(n => parseTarget(n) === null)).toBe(true) // decide refuses all for a never list it cannot read
  })
})
