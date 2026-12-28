import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../services/compose', () => ({ composeStop: vi.fn(async () => {}), startUnderWay: vi.fn(() => false) }))
vi.mock('../../../services/docker', () => ({ projectContainers: vi.fn() }))

import { composeStop, startUnderWay } from '../../../services/compose'
import { projectContainers } from '../../../services/docker'
import { endStopUnderWay } from '../../../services/executor/stopUnderWay'

const FILE = '/opt/sandboxes/u/p9m-a/docker-compose.yml'
const are = (states: Record<string, string>) => vi.mocked(projectContainers).mockResolvedValue(
  Object.entries(states).map(([service, state]) => ({ service, state, error: '', mounts: [] })))

describe('endStopUnderWay', () => {
  beforeEach(() => { vi.mocked(composeStop).mockReset().mockImplementation(async () => { are({ sandbox: 'exited' }) }); vi.mocked(startUnderWay).mockReturnValue(false)
    vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  it('the sandbox has stopped and one beside it has not yet: waits for the end of the stop', async () => {
    are({ sandbox: 'exited', frps: 'exited', socat: 'exited', egress: 'exited', dns: 'running' })
    await endStopUnderWay('p9m-a', FILE)
    expect(composeStop).toHaveBeenCalledExactlyOnceWith(FILE)
  })
  it("Docker's list still has the last one as running after the stop: waits until it has not", async () => {
    const list = (frps: string) => ['sandbox', 'frps'].map(service => ({ service, state: service === 'frps' ? frps : 'exited', error: '', mounts: [] }))
    vi.mocked(projectContainers).mockReset().mockResolvedValueOnce(list('running')).mockResolvedValueOnce(list('running')).mockResolvedValue(list('exited'))
    await endStopUnderWay('p9m-a', FILE)
    expect(composeStop).toHaveBeenCalledOnce()
    expect(projectContainers).toHaveBeenCalledTimes(3)
  })
  it('all of it has stopped, or it has no containers: nothing to wait for', async () => {
    are({ sandbox: 'exited', frps: 'exited', socat: 'exited', dns: 'exited' })
    await endStopUnderWay('p9m-a', FILE)
    are({})
    await endStopUnderWay('p9m-a', FILE)
    expect(composeStop).not.toHaveBeenCalled()
  })
  it('the sandbox runs: it is never stopped', async () => {
    are({ sandbox: 'running', frps: 'running', socat: 'exited' })
    await endStopUnderWay('p9m-a', FILE)
    expect(composeStop).not.toHaveBeenCalled()
  })
  it('half started by another start: that one is left alone', async () => {
    are({ sandbox: 'exited', dns: 'running' })
    vi.mocked(startUnderWay).mockReturnValue(true)
    await endStopUnderWay('p9m-a', FILE)
    expect(composeStop).not.toHaveBeenCalled()
  })
  it('two starts at once: one stop, and both go on only after it', async () => {
    are({ sandbox: 'exited', dns: 'running' })
    let ended = () => {}
    vi.mocked(composeStop).mockImplementationOnce(() => new Promise<void>(res => { ended = () => { are({ sandbox: 'exited' }); res() } }))
    const past: number[] = []
    const both = Promise.all([1, 2].map(n => endStopUnderWay('p9m-a', FILE).then(() => past.push(n))))
    await vi.waitFor(() => expect(composeStop).toHaveBeenCalledOnce())
    expect(past).toEqual([])
    ended()
    await both
    expect(composeStop).toHaveBeenCalledOnce()
    // The next start looks again
    are({ sandbox: 'exited', dns: 'running' })
    await endStopUnderWay('p9m-a', FILE)
    expect(composeStop).toHaveBeenCalledTimes(2)
  })
  it('the stop fails: the start is tried all the same', async () => {
    are({ sandbox: 'exited', dns: 'running' })
    vi.mocked(composeStop).mockRejectedValueOnce(new Error('no'))
    await expect(endStopUnderWay('p9m-a', FILE)).resolves.toBeUndefined()
  })
  it('Docker cannot be asked: left to the start', async () => {
    vi.mocked(projectContainers).mockRejectedValue(new Error('no answer'))
    await endStopUnderWay('p9m-a', FILE)
    expect(composeStop).not.toHaveBeenCalled()
  })
})
