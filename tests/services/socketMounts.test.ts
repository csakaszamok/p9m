import { describe, it, expect } from 'vitest'
import { directSocketWarning, ownSocketWarning, projectContainers } from '../../services/socketMounts'

const SOCK = '/var/run/docker.sock'
const FIX = "Download this release's docker-compose.yml, then docker compose up -d (docs: Upgrading)."

describe('directSocketWarning: a compose file from before the Docker filter', () => {
  it('Traefik and Sablier both mount the socket', () => {
    expect(directSocketWarning([
      { service: 'p9m', mounts: [SOCK, '/opt/p9m/data'] }, { service: 'traefik', mounts: [SOCK, '/opt/p9m/certs'] },
      { service: 'sablier', mounts: [SOCK] },
    ])).toBe(`[security] WARNING: Traefik and Sablier mount the Docker socket: a break-in into either gives the host. ${FIX}`)
  })
  it('only one of them does', () => {
    expect(directSocketWarning([{ service: 'traefik', mounts: [SOCK] }, { service: 'sablier', mounts: ['/x'] }]))
      .toBe(`[security] WARNING: Traefik mounts the Docker socket: a break-in into it gives the host. ${FIX}`)
    expect(directSocketWarning([{ service: 'sablier', mounts: [SOCK] }]))
      .toBe(`[security] WARNING: Sablier mounts the Docker socket: a break-in into it gives the host. ${FIX}`)
  })
  it('nothing to say with this release\'s compose file: only Purgatorium and docker-filter mount it', () => {
    expect(directSocketWarning([
      { service: 'p9m', mounts: [SOCK] }, { service: 'docker-filter', mounts: [SOCK, '/var/lib/docker/volumes/p9m_docker_filter_traefik/_data'] },
      { service: 'traefik', mounts: ['/var/lib/docker/volumes/p9m_docker_filter_traefik/_data'] }, { service: 'sablier', mounts: [] },
    ])).toBeNull()
    expect(directSocketWarning([])).toBeNull()
  })
  it('Docker Desktop\'s name for the socket counts too', () => {
    expect(directSocketWarning([{ service: 'traefik', mounts: ['/run/host-services/docker.proxy.sock'] }])).toContain('Traefik mounts')
  })
})

describe('ownSocketWarning: Purgatorium itself still mounts the Docker socket', () => {
  it('says its calls are not checked, and how to change that', () => {
    expect(ownSocketWarning([{ service: 'p9m', mounts: [SOCK, '/opt/p9m/data'] }, { service: 'docker-filter', mounts: [SOCK] }]))
      .toBe(`[security] WARNING: Purgatorium mounts the Docker socket: docker-filter does not check what it asks Docker (a break-in into Purgatorium gives the host). ${FIX}`)
    expect(ownSocketWarning([{ service: 'p9m', mounts: ['/run/host-services/docker.proxy.sock'] }])).toContain('Purgatorium mounts')
  })
  it('nothing to say with this release\'s compose file: Purgatorium mounts the filter\'s volume, only docker-filter the socket', () => {
    expect(ownSocketWarning([
      { service: 'p9m', mounts: ['/var/lib/docker/volumes/p9m_docker_filter_p9m/_data', '/opt/p9m/data'] },
      { service: 'docker-filter', mounts: [SOCK] }, { service: 'traefik', mounts: [SOCK] },
    ])).toBeNull()
    expect(ownSocketWarning([])).toBeNull()
  })
})

describe('projectContainers: the containers of Purgatorium\'s own compose project', () => {
  const self = { Config: { Labels: { 'com.docker.compose.project': 'p9m' } } }
  it('lists each service with its mount sources, asking Docker for that project only', async () => {
    let asked: unknown
    const got = await projectContainers({
      inspectSelf: async () => self,
      list: async filters => {
        asked = filters
        const listed: { Labels: Record<string, string>; Mounts: { Source?: string; Name?: string }[] }[] = [
          { Labels: { 'com.docker.compose.service': 'traefik' }, Mounts: [{ Source: SOCK }, { Source: '/opt/p9m/certs' }] },
          { Labels: { 'com.docker.compose.service': 'sablier' }, Mounts: [{ Name: 'p9m_sablier_data' }] },
          { Labels: {}, Mounts: [{ Source: SOCK }] },
        ]
        return listed
      },
    })
    expect(asked).toEqual({ label: ['com.docker.compose.project=p9m'] })
    expect(got).toEqual([{ service: 'traefik', mounts: [SOCK, '/opt/p9m/certs'] }, { service: 'sablier', mounts: [] }])
  })
  it('cannot tell (not in Docker, not from compose, Docker not answering): none', async () => {
    expect(await projectContainers({ inspectSelf: async () => ({ Config: { Labels: {} } }), list: async () => { throw new Error('never') } })).toEqual([])
    expect(await projectContainers({ inspectSelf: async () => { throw new Error('no such container') }, list: async () => [] })).toEqual([])
    expect(await projectContainers({ inspectSelf: async () => self, list: async () => { throw new Error('ECONNREFUSED') } })).toEqual([])
  })
})
