import { describe, it, expect } from 'vitest'
import { verdict, sentUrl, trimList, trimDetails, trimEvent, type Client } from '../../../services/dockerFilter/rules'

const CLIENTS: Client[] = ['traefik', 'sablier']
const NO = { allow: false }

describe('verdict: what each client may call', () => {
  const reads: [string, string, string][] = [
    ['GET', '/_ping', 'none'],
    ['HEAD', '/_ping', 'none'],
    ['GET', '/version', 'none'],
    ['GET', '/events', 'events'],
    ['GET', '/containers/json', 'list'],
    ['GET', '/containers/abc123/json', 'details'],
    ['GET', '/containers/p9m-x_1.y/json', 'details'],
  ]
  for (const client of CLIENTS) {
    it.each(reads)(`${client}: %s %s passes (trim %s)`, (method, path, trim) => {
      for (const url of [path, `/v1.44${path}`, `${path}?all=1&filters=%7B%7D`, `/v1.51${path}?x=1`]) {
        expect(verdict(client, method, url)).toEqual({ allow: true, trim })
      }
    })
  }
  it('the method in any case', () => {
    expect(verdict('traefik', 'get', '/version')).toEqual({ allow: true, trim: 'none' })
  })

  // Sablier 1.18 waits for a container it stopped: POST /containers/{id}/wait?condition=not-running (seen in the e2e run)
  it.each(['/v1.44/containers/abc/start', '/containers/abc/stop?t=10', '/containers/abc/start', '/v1.44/containers/abc/stop',
    '/v1.48/containers/p9m-x-socat/wait', '/containers/abc/wait?condition=not-running'])(
    'POST %s: Sablier only', url => {
      expect(verdict('sablier', 'POST', url)).toEqual({ allow: true, trim: 'none' })
      expect(verdict('traefik', 'POST', url)).toEqual(NO)
    })

  const refused: [string, string][] = [
    ['POST', '/containers/create'],
    ['POST', '/containers/abc/exec'],
    ['GET', '/containers/abc/archive?path=/'],
    ['GET', '/containers/abc/export'],
    ['GET', '/containers/abc/logs'],
    ['GET', '/images/json'],
    ['GET', '/volumes'],
    ['GET', '/networks'],
    ['GET', '/info'],
    ['DELETE', '/containers/abc'],
    ['POST', '/containers/abc/kill'],
    ['HEAD', '/version'],
    ['PUT', '/containers/json'],
    ['POST', '/containers/json'],
    ['GET', '/containers/abc/start'],
    ['POST', '/events'],
  ]
  it.each(refused)('%s %s: refused for both', (method, url) => {
    for (const client of CLIENTS) {
      expect(verdict(client, method, url)).toEqual(NO)
      expect(verdict(client, method, `/v1.44${url}`)).toEqual(NO)
    }
  })

  it.each([
    '/containers/../images/json', '//containers/json', '/containers/json/', '/containers/%2e%2e/json', '/containers/./json',
    '/containers/../json', '/containers/a/b/json', '/v1/containers/json', '/v1.44/v1.44/version', '/containers/a%2Fb/json',
    '/containers//json', '', 'containers/json', '/version/', '/_ping/../images/json', '/v1.44//version', '/V1.44/version',
    'http://evil/version', '/containers/a b/json',
  ])('path trick %j: refused', url => {
    for (const client of CLIENTS) expect(verdict(client, 'GET', url)).toEqual(NO)
  })
  it.each(['/containers/../start', '/containers/./stop', '/containers/a/../b/start'])('path trick %j: refused for Sablier\'s POST', url => {
    expect(verdict('sablier', 'POST', url)).toEqual(NO)
  })
})

describe('sentUrl: what Docker is asked', () => {
  const RUNNING = '?filters=%7B%22label%22%3A%5B%22traefik.enable%22%5D%2C%22status%22%3A%5B%22running%22%5D%7D'

  it.each([
    ['/containers/json', `/containers/json${RUNNING}`],
    ['/v1.44/containers/json?all=1', `/v1.44/containers/json${RUNNING}`],
    ['/v1.51/containers/json?all=1&filters=%7B%22status%22%3A%5B%22exited%22%5D%7D', `/v1.51/containers/json${RUNNING}`],
  ])('Traefik\'s list %s: the running containers it may route to only, whatever it asked for', (url, sent) => {
    expect(sentUrl('traefik', 'GET', url)).toBe(sent)
  })
  it.each(['/v1.44/containers/abc/json', '/v1.44/events?filters=%7B%7D', '/version?x=1', '/_ping'])('Traefik\'s other calls as they came: %s', url => {
    expect(sentUrl('traefik', 'GET', url)).toBe(url)
  })
  it('Sablier\'s list as it came: it wakes the stopped ones', () => {
    const url = '/v1.51/containers/json?all=1&filters=%7B%22label%22%3A%7B%22sablier.enable%3Dtrue%22%3Atrue%7D%7D'
    expect(sentUrl('sablier', 'GET', url)).toBe(url)
  })
})

describe('trimList: a list entry without its command and mounts', () => {
  const entry = {
    Id: 'abc', Names: ['/p9m-x-socat'], Image: 'img', ImageID: 'sha256:1', Labels: { 'traefik.enable': 'true' }, State: 'running',
    Status: 'Up 2 minutes (healthy)', Created: 1, Ports: [{ PrivatePort: 8080, Type: 'tcp' }],
    HostConfig: { NetworkMode: 'traefik-net', Binds: ['/secret:/x'] },
    NetworkSettings: { Networks: { 'traefik-net': { IPAddress: '10.64.0.5' } } },
    Command: 'frps --token s3cret', Mounts: [{ Source: '/opt/sandboxes/x' }], SizeRw: 5,
  }
  it('keeps exactly the fields Traefik and Sablier use', () => {
    expect(trimList([entry])).toEqual([{
      Id: 'abc', Names: ['/p9m-x-socat'], Image: 'img', ImageID: 'sha256:1', Labels: { 'traefik.enable': 'true' }, State: 'running',
      Status: 'Up 2 minutes (healthy)', Created: 1, Ports: [{ PrivatePort: 8080, Type: 'tcp' }],
      HostConfig: { NetworkMode: 'traefik-net' },
      NetworkSettings: { Networks: { 'traefik-net': { IPAddress: '10.64.0.5' } } },
    }])
    expect(JSON.stringify(trimList([entry]))).not.toContain('s3cret')
  })
  it('anything that is not a list: an empty list; an entry that is not an object: an empty one', () => {
    expect(trimList({ Env: ['A=s3cret'] })).toEqual([])
    expect(trimList(null)).toEqual([])
    expect(trimList(['s3cret', null])).toEqual([{}, {}])
  })
})

describe('trimDetails: a container\'s details without anything secret', () => {
  const details = {
    Id: 'abc', Name: '/p9m', Created: '2026-12-14T00:00:00Z', Image: 'sha256:1', RestartCount: 0,
    Path: '/bin/s3cret', Args: ['--password=s3cret'], Mounts: [{ Source: '/s3cret' }], Driver: 'overlay2',
    State: {
      Status: 'running', Running: true, Paused: false, Restarting: false, OOMKilled: false, Dead: false, ExitCode: 0,
      StartedAt: 't1', FinishedAt: 't0', Pid: 4242, Error: 's3cret',
      Health: { Status: 'healthy', FailingStreak: 0, Log: [{ Output: 's3cret', ExitCode: 0 }] },
    },
    Config: {
      Labels: { 'com.docker.compose.service': 'p9m' }, Image: 'ghcr.io/csakaszamok/p9m:0.21.26', Hostname: 'p9m',
      ExposedPorts: { '3000/tcp': {} }, Env: ['ADMIN_TOKEN=s3cret'], Cmd: ['run', 's3cret'], Entrypoint: ['s3cret'],
      Healthcheck: { Test: ['CMD', 'curl', '-u', 'admin:s3cret'] }, User: 'root',
    },
    HostConfig: { NetworkMode: 'traefik-net', RestartPolicy: { Name: 'unless-stopped' }, Binds: ['/s3cret:/x'], Privileged: false },
    NetworkSettings: { Networks: { 'traefik-net': { IPAddress: '10.64.0.5' } }, Ports: {} },
  }
  it('keeps exactly the listed fields', () => {
    expect(trimDetails(details)).toEqual({
      Id: 'abc', Name: '/p9m', Created: '2026-12-14T00:00:00Z', Image: 'sha256:1', RestartCount: 0,
      State: {
        Status: 'running', Running: true, Paused: false, Restarting: false, OOMKilled: false, Dead: false, ExitCode: 0,
        StartedAt: 't1', FinishedAt: 't0', Health: { Status: 'healthy', FailingStreak: 0 },
      },
      Config: {
        Labels: { 'com.docker.compose.service': 'p9m' }, Image: 'ghcr.io/csakaszamok/p9m:0.21.26', Hostname: 'p9m',
        ExposedPorts: { '3000/tcp': {} },
      },
      HostConfig: { NetworkMode: 'traefik-net', RestartPolicy: { Name: 'unless-stopped' } },
      NetworkSettings: { Networks: { 'traefik-net': { IPAddress: '10.64.0.5' } }, Ports: {} },
    })
  })
  it('no environment, command line or command output is left', () => {
    expect(JSON.stringify(trimDetails(details))).not.toContain('s3cret')
  })
  it('a container without a health check, and something that is not an object', () => {
    const plain = trimDetails({ Id: 'x', State: { Status: 'exited', ExitCode: 1 } }) as { State: Record<string, unknown> }
    expect(plain).toEqual({ Id: 'x', State: { Status: 'exited', ExitCode: 1 } })
    expect(trimDetails('s3cret')).toEqual({})
    expect(trimDetails([{ Env: ['s3cret'] }])).toEqual({})
    expect(trimDetails({ State: 's3cret', Config: 's3cret', HostConfig: ['s3cret'] })).toEqual({})
  })
})

describe('trimEvent: container life events only, never an exec', () => {
  const event = (Action: string, Type = 'container') => ({
    Type, Action, status: Action, id: 'abc', from: 'img', scope: 'local', time: 1, timeNano: 2,
    Actor: { ID: 'abc', Attributes: { name: 'p9m-x', 'sablier.group': 'x' }, Secret: 's3cret' }, extra: 's3cret',
  })
  it('passes a start event with only the listed fields', () => {
    expect(trimEvent(event('start'))).toEqual({
      Type: 'container', Action: 'start', status: 'start', id: 'abc', from: 'img', scope: 'local', time: 1, timeNano: 2,
      Actor: { ID: 'abc', Attributes: { name: 'p9m-x', 'sablier.group': 'x' } },
    })
  })
  it.each(['create', 'start', 'restart', 'stop', 'die', 'kill', 'destroy', 'pause', 'unpause', 'rename', 'update', 'oom',
    'health_status: healthy', 'health_status: unhealthy', 'health_status'])('passes %j', action => {
    expect(trimEvent(event(action))).not.toBeNull()
  })
  it.each(['exec_create: sh -c s3cret', 'exec_start: sh -c s3cret', 'exec_die', 'attach', 'top', 'copy', 'archive-path', 'commit',
    'export', 'resize', 'starting', 'health_statuses', 'health_status: sh -c s3cret', ''])('drops %j', action => {
    expect(trimEvent(event(action))).toBeNull()
  })
  it('drops what is not a container event, and what is not an object', () => {
    expect(trimEvent(event('start', 'network'))).toBeNull()
    expect(trimEvent(event('start', 'image'))).toBeNull()
    expect(trimEvent({ Action: 'start' })).toBeNull()
    expect(trimEvent({ Type: 'container', Action: 5 })).toBeNull()
    expect(trimEvent('start')).toBeNull()
    expect(trimEvent(null)).toBeNull()
  })
  it('a passed event\'s status never carries an exec command (an old-style status of another action)', () => {
    const e = { ...event('start'), status: 'exec_start: sh -c s3cret' }
    expect(JSON.stringify(trimEvent(e))).not.toContain('s3cret')
  })
})

describe('ruleName: the rule a call passes by, for the log', () => {
  it('names the rule without the id, the version prefix and the query', async () => {
    const { ruleName } = await import('../../../services/dockerFilter/rules')
    expect(ruleName('sablier', 'post', '/v1.44/containers/abc/start?x=1')).toBe('POST /containers/{id}/start')
    expect(ruleName('traefik', 'GET', '/containers/abc/json')).toBe('GET /containers/{id}/json')
    expect(ruleName('traefik', 'POST', '/containers/abc/start')).toBeNull()
  })
})
