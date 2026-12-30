import { describe, it, expect, vi } from 'vitest'
import { composeCreate, composeStop, composeUpService } from '../../services/compose'

const noted = vi.hoisted(() => [] as string[])
vi.mock('../../services/executor/remadeAsleep', () => ({ remadeAsleep: async (dir: string, make: () => Promise<void>) => { noted.push(dir); await make() } }))

describe('composeUpService', () => {
  // compose's own recreate makes the new container under a temporary name (<id>_<name>) and renames it at the end:
  // Sablier puts that name into the sandbox's group, and until its reconciliation (about a minute) the wake fails
  // with "No such container: <id>_<name>". Removing first, the new container is made under its own name.
  it('removes the service container first, then creates it under its own name (started or not)', async () => {
    const exec = vi.fn(async (_cmd: string) => {})
    await composeUpService('/s/p9m-a/docker-compose.yml', 'socat', true, exec)
    expect(exec.mock.calls.map(c => c[0])).toEqual([
      'docker compose -f "/s/p9m-a/docker-compose.yml" rm -s -f "socat"',
      'docker compose -f "/s/p9m-a/docker-compose.yml" up -d --no-deps "socat"',
    ])
    exec.mockClear()
    await composeUpService('/s/p9m-a/docker-compose.yml', 'sandbox', false, exec)
    expect(exec.mock.calls.map(c => c[0])).toEqual([
      'docker compose -f "/s/p9m-a/docker-compose.yml" rm -s -f "sandbox"',
      'docker compose -f "/s/p9m-a/docker-compose.yml" up --no-start --no-deps "sandbox"',
    ])
  })
})

// Else its time asleep would begin again with the new container
describe('a sandbox made anew while asleep', () => {
  const file = '/s/p9m-a/docker-compose.yml', exec = async () => {}
  it.each<[string, () => Promise<void>, string[]]>([
    ['composeCreate', () => composeCreate(file, exec), ['/s/p9m-a']],
    ['composeUpService of the sandbox, left stopped', () => composeUpService(file, 'sandbox', false, exec), ['/s/p9m-a']],
    ['composeUpService of the sandbox, started', () => composeUpService(file, 'sandbox', true, exec), []],
    ['composeUpService of another service', () => composeUpService(file, 'socat', false, exec), []],
  ])('%s', async (_what, work, dirs) => {
    noted.length = 0
    await work()
    expect(noted).toEqual(dirs)
  })
})

// A renew of its gateway removes a container compose has just listed: the stop ends with an error, and leaves the others running
describe('composeStop beside a container being made anew', () => {
  const gone = () => Object.assign(new Error('Command failed: docker compose stop\n Container p9m-a-egress  Stopping\nError response from daemon: No such container: 8976db45'), { stderr: 'Error response from daemon: No such container: 8976db45' })
  const stop = (exec: (cmd: string) => Promise<void>) => composeStop('/s/p9m-a/docker-compose.yml', undefined, exec)
  it('stops again, with the containers there are by then', async () => {
    const exec = vi.fn(async (_: string) => {}).mockRejectedValueOnce(gone()).mockRejectedValueOnce(gone())
    await stop(exec)
    expect(exec.mock.calls.map(c => c[0])).toEqual(Array(3).fill('docker compose -f "/s/p9m-a/docker-compose.yml" stop'))
  })
  it('any other failure, or one that does not end: thrown', async () => {
    const other = vi.fn(async (_: string) => { throw new Error('Cannot connect to the Docker daemon') })
    await expect(stop(other)).rejects.toThrow('Cannot connect')
    expect(other).toHaveBeenCalledTimes(1)
    const always = vi.fn(async (_: string) => { throw gone() })
    await expect(stop(always)).rejects.toThrow('No such container')
    expect(always).toHaveBeenCalledTimes(3)
  })
})
