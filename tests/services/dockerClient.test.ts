import { describe, it, expect } from 'vitest'
import { dockerode, dockerSocketPath } from '../../services/dockerClient'

describe('dockerSocketPath', () => {
  it("is DOCKER_HOST's unix socket, else the usual one", () => {
    expect(dockerSocketPath({ DOCKER_HOST: 'unix:///run/docker-filter/docker.sock' })).toBe('/run/docker-filter/docker.sock')
    expect(dockerSocketPath({})).toBe('/var/run/docker.sock')
    expect(dockerSocketPath({ DOCKER_HOST: '' })).toBe('/var/run/docker.sock')
  })
  it('refuses anything else: Docker is not reached over a network', () => {
    for (const DOCKER_HOST of ['tcp://x:2375', 'ssh://x', 'unix://', 'unix://relative.sock', '/var/run/docker.sock']) {
      expect(() => dockerSocketPath({ DOCKER_HOST }), DOCKER_HOST).toThrow('DOCKER_HOST must be a unix socket')
    }
  })
})

describe('dockerode', () => {
  it('is one shared client', () => { expect(dockerode()).toBe(dockerode()) })
})
