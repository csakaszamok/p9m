import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import Dockerode from 'dockerode'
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

  // docker-modem's own layer follows a redirect, and throws where nobody catches it at an address it does not know
  it.skipIf(process.platform === 'win32')('follows no redirect; an ordinary answer and a body are as before', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-dc-')), socketPath = path.join(dir, 's')
    const asked: string[] = []
    const server = http.createServer((req, res) => {
      asked.push(req.url!)
      if (req.url === '/info') return void res.end('{"ID":"x"}')
      if (req.method === 'POST') { let body = ''; req.on('data', d => { body += d }); return void req.on('end', () => { res.statusCode = 201; res.end(JSON.stringify({ Id: JSON.parse(body).Image })) }) }
      res.writeHead(302, { location: req.url!.includes('odd') ? 'nowhere:x' : '/info' }); res.end('{"message":"over there"}')
    })
    await new Promise<void>(r => server.listen(socketPath, r))
    try {
      const docker = new Dockerode({ socketPath })
      expect(await docker.info()).toEqual({ ID: 'x' })
      expect((await docker.createContainer({ Image: 'i' })).id).toBe('i')
      asked.length = 0
      for (const id of ['away', 'odd']) await expect(docker.getContainer(id).inspect()).rejects.toMatchObject({ statusCode: 302 })
      expect(asked).toEqual(['/containers/away/json', '/containers/odd/json'])
    } finally { server.closeAllConnections(); server.close(); fs.rmSync(dir, { recursive: true, force: true }) }
  })
})
