import { describe, it, expect, vi } from 'vitest'
import { issueProjectLink, takeProjectLink, projectDirFiles, projectLinkAnswer } from '../../services/projectLink'
import { generateCertBundle } from '../../services/tls'

const T = 1_000_000
const OF = { owner: 'alice@example.com', created: '2026-12-22T10:00:00.000Z' }
const good = generateCertBundle('127.0.0.1', 'p9m-shop', 1024, ['shop-docker.example.com'])
const other = generateCertBundle('127.0.0.1', 'p9m-x', 1024)

describe('the project folder link', () => {
  it('works once, for 5 minutes from when it was made', () => {
    const a = issueProjectLink('p9m-shop', OF, 'k', T)
    expect(a).toMatch(/^[A-Za-z0-9_-]{40,}$/)
    expect(takeProjectLink(a, T + 299_000)).toEqual({ sandbox: 'p9m-shop', of: OF, keys: 'k', grant: null })
    expect(takeProjectLink(issueProjectLink('p9m-shop', OF, 'k', T, 'code'), T)).toEqual({ sandbox: 'p9m-shop', of: OF, keys: 'k', grant: 'code' })
    expect(takeProjectLink(a, T + 299_500)).toBeNull() // used
    const b = issueProjectLink('p9m-shop', OF, 'k', T)
    expect(takeProjectLink(b, T + 300_001)).toBeNull() // expired
    expect(takeProjectLink('nope', T)).toBeNull()
  })

  it('the .p9m folder: its files, the key checked against the certificate and the CA first', () => {
    const files = projectDirFiles({ name: 'p9m-shop', ca_cert: good.caCert, client_cert: good.clientCert, client_key: good.clientKey, docker_host: 'shop-docker.example.com' }, 'https://p9m.example.com')
    expect(Object.fromEntries(files.map(f => [f.name, f.data]))).toEqual({
      '.p9m/.gitignore': '*\n',
      '.p9m/p9m.env': 'P9M_URL=https://p9m.example.com\nP9M_SANDBOX=p9m-shop\nP9M_DOCKER_HOST=tcp://shop-docker.example.com:443\n',
      '.p9m/docker/ca.pem': good.caCert,
      '.p9m/docker/cert.pem': good.clientCert,
      '.p9m/docker/key.pem': good.clientKey,
    })
    expect(files.find(f => f.name === '.p9m/docker/key.pem')!.mode).toBe(0o600)
    expect(() => projectDirFiles({ name: 'p9m-shop', ca_cert: good.caCert, client_cert: good.clientCert, client_key: other.clientKey, docker_host: 'x' }, 'https://p9m.example.com')).toThrow(/does not match/)
  })

  it("says the sandbox's Docker address with the public https port", () => {
    vi.stubEnv('HTTP_PORT', '8080'); vi.stubEnv('HTTPS_PORT', '8443'); vi.stubEnv('HOST_DOMAIN', 'example.com'); vi.stubEnv('PUBLIC_URL', 'https://p9m.example.com:8443')
    try {
      const files = projectDirFiles({ name: 'p9m-shop', ca_cert: good.caCert, client_cert: good.clientCert, client_key: good.clientKey, docker_host: 'shop-docker.example.com' }, 'https://p9m.example.com:8443')
      expect(files.find(f => f.name === '.p9m/p9m.env')!.data).toContain('P9M_DOCKER_HOST=tcp://shop-docker.example.com:8443\n')
      const answer = projectLinkAnswer('p9m-shop', 'tok')
      expect(answer.url).toBe('https://p9m.example.com:8443/project-dir/tok')
      expect(answer.command).toContain(`"${answer.url}"`)
      expect(answer.context_commands.join('\n')).toMatch(/host=tcp:\/\/[a-z0-9.-]+:8443,/)
    } finally { vi.unstubAllEnvs() }
  })
})
