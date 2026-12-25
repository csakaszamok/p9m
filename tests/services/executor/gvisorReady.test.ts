import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const docker = vi.hoisted(() => ({ dockerRuntimes: vi.fn<() => Promise<string[]>>() }))
vi.mock('../../../services/docker', () => docker)

import { waitForGvisor } from '../../../services/executor/gvisorReady'

const WITHOUT = ['runc'], WITH = ['runc', 'gvisor']
let warn: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  docker.dockerRuntimes.mockReset().mockResolvedValue(WITHOUT)
  vi.stubEnv('P9M_GVISOR_SERVICE', 'on')
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks() })

describe('waitForGvisor', () => {
  it('the service not in use: at once, without a question to Docker', async () => {
    vi.stubEnv('P9M_GVISOR_SERVICE', '')
    expect(await waitForGvisor()).toBe(true)
    expect(docker.dockerRuntimes).not.toHaveBeenCalled()
  })

  it('listed at the third question: true', async () => {
    docker.dockerRuntimes.mockResolvedValueOnce(WITHOUT).mockResolvedValueOnce(WITHOUT).mockResolvedValue(WITH)
    expect(await waitForGvisor({ everyMs: 1 })).toBe(true)
    expect(docker.dockerRuntimes).toHaveBeenCalledTimes(3)
    expect(warn).not.toHaveBeenCalled()
  })

  it('a Docker that does not answer counts as not yet', async () => {
    docker.dockerRuntimes.mockRejectedValueOnce(new Error('connect ENOENT')).mockResolvedValue(WITH)
    expect(await waitForGvisor({ everyMs: 1 })).toBe(true)
    expect(docker.dockerRuntimes).toHaveBeenCalledTimes(2)
  })

  it('never listed: false after 2 minutes, asked every 2 s, with one warning', async () => {
    vi.useFakeTimers()
    let answer: boolean | undefined
    void waitForGvisor().then(a => { answer = a })
    await vi.advanceTimersByTimeAsync(119_000)
    expect(answer).toBeUndefined()
    expect(docker.dockerRuntimes).toHaveBeenCalledTimes(60)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(answer).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/p9m-gvisor.*docker compose ps.*a visit or Start brings them up then/))
  })

  // docker info has no time limit of its own
  it.each(['answers', 'fails'])('a question that is not answered in time: false after the time with the one warning, and nothing when it %s later', async how => {
    vi.useFakeTimers()
    let later!: () => void
    docker.dockerRuntimes.mockReset().mockReturnValue(new Promise((yes, no) => { later = () => how === 'answers' ? yes(WITH) : no(new Error('socket hang up')) }))
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      let answer: boolean | undefined
      void waitForGvisor({ withinMs: 10_000 }).then(a => { answer = a })
      await vi.advanceTimersByTimeAsync(9_999)
      expect(answer).toBeUndefined()
      await vi.advanceTimersByTimeAsync(1)
      expect(answer).toBe(false)
      expect(warn).toHaveBeenCalledTimes(1)
      later()
      vi.useRealTimers()
      await new Promise(r => setTimeout(r, 10))
      expect(unhandled).not.toHaveBeenCalled()
      expect(warn).toHaveBeenCalledTimes(1)
    } finally { process.off('unhandledRejection', unhandled) }
  })
})
