import { describe, it, expect } from 'vitest'
import { publicHost, publicPorts, publicTcp, withPublicPort, withPublicPorts } from '../../services/publicPorts'

const env = { HTTP_PORT: '8080', HTTPS_PORT: '8443' }

describe('publicPorts', () => {
  it('are 80, 443 and 8081 when nothing is set, or set to nothing', () => {
    expect(publicPorts({})).toEqual({ http: 80, https: 443, api: 8081 })
    expect(publicPorts({ HTTP_PORT: '', HTTPS_PORT: '', P9M_API_PORT: '' })).toEqual({ http: 80, https: 443, api: 8081 })
  })
  it('are what is set', () => {
    expect(publicPorts({ ...env, P9M_API_PORT: '8181' })).toEqual({ http: 8080, https: 8443, api: 8181 })
  })
  it('refuses what is not a port, and says which setting it is', () => {
    for (const bad of ['0', '65536', '80 ', 'x', '-1']) expect(() => publicPorts({ HTTP_PORT: bad })).toThrow(/HTTP_PORT/)
    expect(() => publicPorts({ HTTPS_PORT: '1e3' })).toThrow(/HTTPS_PORT/)
    expect(() => publicPorts({ P9M_API_PORT: '127.0.0.1:8081' })).toThrow(/P9M_API_PORT/)
  })
})

describe('publicHost', () => {
  it("has the port when it is not the scheme's own", () => {
    expect(publicHost('a.lvh.me', 'http', env)).toBe('a.lvh.me:8080')
    expect(publicHost('a.lvh.me', 'https', env)).toBe('a.lvh.me:8443')
    expect(publicHost('a.lvh.me', 'https', {})).toBe('a.lvh.me')
    expect(publicHost('a.lvh.me', 'http', {})).toBe('a.lvh.me')
  })
  it('keeps the port a host has', () => {
    expect(publicHost('a.lvh.me:8080', 'http', env)).toBe('a.lvh.me:8080')
  })
})

describe('publicTcp', () => {
  it('always says the port: ssh, docker and database clients have to be told', () => {
    expect(publicTcp('a-docker.lvh.me', {})).toBe('a-docker.lvh.me:443')
    expect(publicTcp('a-docker.lvh.me', env)).toBe('a-docker.lvh.me:8443')
  })
})

describe('withPublicPort', () => {
  const e = { ...env, HOST_DOMAIN: 'lvh.me' }
  it("adds the port to an address of a sandbox, and leaves the rest of it as it is", () => {
    expect(withPublicPort('http://a-web.lvh.me', e)).toBe('http://a-web.lvh.me:8080')
    expect(withPublicPort('https://a-web.lvh.me/x?y=1', e)).toBe('https://a-web.lvh.me:8443/x?y=1')
    expect(withPublicPort('https://a-web.apps.test', { ...e, APPS_DOMAIN: 'apps.test' })).toBe('https://a-web.apps.test:8443')
  })
  it('leaves one that has a port, one of another site and what is no address', () => {
    for (const s of ['http://a-web.lvh.me:9000/', 'https://example.com/', 'https://evil-lvh.me/', 'admin', 'tcp://a.lvh.me']) expect(withPublicPort(s, e)).toBe(s)
  })
  it('changes nothing with the usual ports', () => {
    for (const s of ['http://a-web.lvh.me', 'https://a-web.lvh.me/x']) expect(withPublicPort(s, { HOST_DOMAIN: 'lvh.me' })).toBe(s)
  })
})

describe('withPublicPorts', () => {
  const sandbox = { name: 'p9m-a', tunnel_urls: ['a-web.lvh.me'], extras: { portainer_url: 'http://a-portainer.lvh.me', portainer_password: 'x' }, status: 'running' }
  it("a sandbox as it goes out: its apps' names and its extras have the port, the rest stays", () => {
    expect(withPublicPorts(sandbox, { ...env, HOST_DOMAIN: 'lvh.me' })).toEqual({ ...sandbox, tunnel_urls: ['a-web.lvh.me:8080'], extras: { portainer_url: 'http://a-portainer.lvh.me:8080', portainer_password: 'x' } })
    expect(withPublicPorts(sandbox, { ...env, HOST_DOMAIN: 'lvh.me', PUBLIC_URL: 'https://p9m.lvh.me:8443' }).tunnel_urls).toEqual(['a-web.lvh.me:8443'])
  })
  it('the same text with the usual ports, and no field that was not there', () => {
    expect(JSON.stringify(withPublicPorts(sandbox, { HOST_DOMAIN: 'lvh.me' }))).toBe(JSON.stringify(sandbox))
    expect(withPublicPorts({ name: 'p9m-a' } as { name: string; extras?: Record<string, string> }, env)).toEqual({ name: 'p9m-a' })
  })
})
