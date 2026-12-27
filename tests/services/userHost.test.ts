import { describe, it, expect } from 'vitest'
import { userHost, isUserHost, userUrl, onAdminHost } from '../../services/userHost'
import { ownHostTaken } from '../../services/uiHost'
import { publicUrl } from '../../services/publicUrl'

const on = { HOST_DOMAIN: 'p9m.dev', UI_HOST: 'console.p9m.dev', PUBLIC_URL: 'https://console.p9m.dev', USER_HOST: ' SBX.p9m.dev ' } as NodeJS.ProcessEnv
const off = { HOST_DOMAIN: 'p9m.dev', UI_HOST: 'console.p9m.dev', PUBLIC_URL: 'https://console.p9m.dev', USER_HOST: 'off' } as NodeJS.ProcessEnv
const req = (host: string) => new Request('http://localhost/', { headers: { host } })

describe('USER_HOST', () => {
  it('sbx.<HOST_DOMAIN> when empty', () => {
    for (const env of [{ ...off, USER_HOST: undefined }, { ...off, USER_HOST: ' ' }]) {
      expect(userHost(env)).toBe('sbx.p9m.dev')
      expect(userUrl(env)).toBe('https://sbx.p9m.dev')
    }
  })
  it('off when "off" or the same as UI_HOST: everyone on PUBLIC_URL', () => {
    for (const env of [off, { ...off, USER_HOST: 'OFF' }, { ...off, USER_HOST: 'Console.p9m.dev' }, { ...off, USER_HOST: undefined, UI_HOST: 'sbx.p9m.dev' }]) {
      expect(userHost(env)).toBeNull()
      expect(userUrl(env)).toBe('https://console.p9m.dev')
      expect(onAdminHost(req('console.p9m.dev'), env)).toBe(false)
    }
  })
  it('on: the users\' address over PUBLIC_URL\'s scheme; the host by its Host header, port and case ignored', () => {
    expect(userHost(on)).toBe('sbx.p9m.dev')
    expect(userUrl(on)).toBe('https://sbx.p9m.dev')
    expect(userUrl({ ...on, PUBLIC_URL: 'http://console.p9m.dev/' })).toBe('http://sbx.p9m.dev')
    expect(isUserHost('SBX.p9m.dev:443', on)).toBe(true)
    expect(isUserHost('console.p9m.dev', on)).toBe(false)
    expect(isUserHost(null, on)).toBe(false)
  })
  it('onAdminHost: anything but USER_HOST', () => {
    expect(onAdminHost(req('console.p9m.dev'), on)).toBe(true)
    expect(onAdminHost(req('sbx.p9m.dev'), on)).toBe(false)
  })
  it('a sandbox may not take it: sbx-<x>.<domain> would not, but a USER_HOST of sbx-users.<domain> would', () => {
    expect(ownHostTaken('sbx', on)).toBeNull()
    expect(ownHostTaken('sbx', { ...on, USER_HOST: 'sbx-users.p9m.dev' })).toBe('sbx-users.p9m.dev')
  })
  it('with other public ports: the address has the port, the name that is compared has not', () => {
    const ports = { ...on, HTTP_PORT: '8080', HTTPS_PORT: '8443' }
    expect(userHost(ports)).toBe('sbx.p9m.dev')
    expect(isUserHost('sbx.p9m.dev:8443', ports)).toBe(true)
    expect(userUrl(ports)).toBe('https://sbx.p9m.dev:8443')
    expect(userUrl({ ...ports, PUBLIC_URL: 'http://console.p9m.dev:8080' })).toBe('http://sbx.p9m.dev:8080')
    // PUBLIC_URL is as its owner wrote it; one Purgatorium makes itself has the port
    expect(userUrl({ ...ports, USER_HOST: 'off' })).toBe('https://console.p9m.dev')
    expect(userUrl({ ...ports, USER_HOST: 'off', PUBLIC_URL: undefined })).toBe('http://console.p9m.dev:8080')
    expect(publicUrl({ ...ports, PUBLIC_URL: 'http://console.p9m.dev:8080/' })).toBe('http://console.p9m.dev:8080')
    expect(publicUrl({ ...ports, PUBLIC_URL: undefined })).toBe('http://console.p9m.dev:8080')
  })
})
