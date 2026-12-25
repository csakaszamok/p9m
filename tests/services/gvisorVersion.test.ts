import { describe, it, expect, vi, beforeEach } from 'vitest'

const execFile = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', () => ({ execFile }))

import { MIN_GVISOR, parseGvisorVersion, gvisorNewEnough, gvisorText, gvisorVersion, _resetGvisorVersion } from '../../services/gvisorVersion'

const OUTPUT = (v: string) => `runsc version ${v}\nspec: 1.2.1\n`
/** As `docker info` shows it on Docker Desktop: in the volume of p9m-gvisor */
const RUNSC = '/var/lib/docker/volumes/p9m_gvisor/_data/20261224.0/runsc'

/** Answers `docker info`, then `docker run`; records the arguments. */
function host(runtimes: unknown, version: string | Error) {
  execFile.mockImplementation((_cmd: string, args: string[], _opts: unknown, cb: (e: Error | null, r?: { stdout: string; stderr: string }) => void) => {
    if (args[0] === 'info') return cb(null, { stdout: JSON.stringify(runtimes), stderr: '' })
    if (version instanceof Error) return cb(version)
    cb(null, { stdout: OUTPUT(version), stderr: '' })
  })
}

beforeEach(() => { execFile.mockReset(); _resetGvisorVersion() })

describe('parseGvisorVersion', () => {
  it("reads runsc's output", () => expect(parseGvisorVersion(OUTPUT('release-20261224.0'))).toEqual([20261224, 0]))
  it('nothing to read: the line of the spec is not the version', () => expect(parseGvisorVersion('spec: 1.2.0')).toBeNull())
  it('its release is written as runsc writes it', () => expect(gvisorText([20261224, 0])).toBe('release-20261224.0'))
})

describe('gvisorNewEnough', () => {
  it('compares against release-20261224.0', () => {
    expect(MIN_GVISOR).toEqual([20261224, 0])
    expect(gvisorNewEnough([20261223, 9])).toBe(false)
    expect(gvisorNewEnough([20261224, 0])).toBe(true)
    expect(gvisorNewEnough([20261224, 1])).toBe(true)
    expect(gvisorNewEnough([20270105, 0])).toBe(true)
  })
})

describe('gvisorVersion', () => {
  it("runs the runsc Docker's runtime list names", async () => {
    host({ runc: { path: 'runc' }, gvisor: { path: RUNSC, runtimeArgs: ['--net-raw'] } }, 'release-20261224.0')
    expect(await gvisorVersion()).toEqual([20261224, 0])
    expect(execFile.mock.calls[1][0]).toBe('docker')
    expect(execFile.mock.calls[1][1]).toEqual(['run', '--rm', '--label', 'p9m.helper=gvisor-version', '--network', 'none', '--mount', `type=bind,src=${RUNSC},dst=/runsc,readonly`, '--entrypoint', '/runsc', 'ghcr.io/csakaszamok/alpine:3.22', '--version'])
  })
  it('no gvisor: null, and no container is run', async () => {
    host({ runc: { path: 'runc' } }, 'release-20261224.0')
    expect(await gvisorVersion()).toBeNull()
    expect(execFile).toHaveBeenCalledTimes(1)
  })
  it('the container fails: null', async () => {
    host({ gvisor: { path: RUNSC } }, new Error('no such image'))
    expect(await gvisorVersion()).toBeNull()
  })
  it('keeps a version that is new enough, asks again about an old one', async () => {
    host({ gvisor: { path: RUNSC } }, 'release-20261201.0')
    expect(await gvisorVersion()).toEqual([20261201, 0])
    host({ gvisor: { path: RUNSC } }, 'release-20261224.0')
    expect(await gvisorVersion()).toEqual([20261224, 0])
    execFile.mockClear()
    expect(await gvisorVersion()).toEqual([20261224, 0])
    expect(execFile).not.toHaveBeenCalled()
  })
})
