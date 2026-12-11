import { describe, it, expect, beforeEach } from 'vitest'
import { parseProcStat, parseMeminfo, coresBusy, sampleHost, hostLoad, resetHostLoad } from '../../services/hostLoad'
import { withServer, type Resources } from '../../services/summary'

const stat = (user: number, idle: number, iowait = 0) =>
  `cpu  ${user} 0 0 ${idle} ${iowait} 0 0 0 0 0\ncpu0 1 0 0 1 0 0 0 0 0 0\ncpu1 1 0 0 1 0 0 0 0 0 0\ncpu2 1 0 0 1 0 0 0 0 0 0\ncpu3 1 0 0 1 0 0 0 0 0 0\nintr 1\n`
const meminfo = 'MemTotal:       32000000 kB\nMemFree:         1000000 kB\nMemAvailable:   24000000 kB\nBuffers:          100 kB\n'

// The panel's sandboxes-only number was 2.09 cores while htop showed about 4 busy: the rest of the host counts too
describe('host load', () => {
  beforeEach(() => resetHostLoad())

  it('reads busy and total time and the number of CPUs from /proc/stat; iowait counts as idle', () => {
    expect(parseProcStat(stat(300, 500, 100))).toEqual({ busy: 300, total: 900, cpus: 4 })
    expect(parseProcStat('nonsense')).toBeNull()
  })

  it('reads used memory as MemTotal - MemAvailable, in bytes', () => {
    expect(parseMeminfo(meminfo)).toBe(8000000 * 1024)
    expect(parseMeminfo('MemTotal: 1 kB\n')).toBeNull()
  })

  it('gives cores busy between two readings', () => {
    // 4 CPUs, half of the time busy: 2 cores
    expect(coresBusy({ busy: 0, total: 0, cpus: 4 }, { busy: 400, total: 800, cpus: 4 })).toBe(2)
    expect(coresBusy({ busy: 5, total: 10, cpus: 4 }, { busy: 5, total: 10, cpus: 4 })).toBeNull()
  })

  it('has nothing after the first round, the rate from the second; nothing where /proc cannot be read', () => {
    let s = stat(0, 0)
    const read = (p: string) => (p === '/proc/stat' ? s : meminfo)
    sampleHost(read)
    expect(hostLoad()).toBeNull()
    s = stat(300, 100) // 300 of 400 busy on 4 CPUs
    sampleHost(read)
    expect(hostLoad()).toEqual({ cpu: 3, memory: 8000000 * 1024 })
    sampleHost(() => { throw new Error('ENOENT') })
    expect(hostLoad()).toBeNull()
  })

  it('the whole server is never shown below the sandboxes alone, nor above the host', () => {
    const r = (): Resources => ({ cpu: { used: 2.09, reserved: 10, host: 8 }, memory: { used: 2e9, reserved: 24e9, host: 29e9 }, disk: { used: 0, over: 0 } })
    expect(withServer(r(), { cpu: 4.1, memory: 3e9 })).toMatchObject({ cpu: { server: 4.1 }, memory: { server: 3e9 } })
    expect(withServer(r(), { cpu: 1.5, memory: 1e9 })).toMatchObject({ cpu: { server: 2.09 }, memory: { server: 2e9 } })
    expect(withServer(r(), { cpu: 9, memory: 40e9 })).toMatchObject({ cpu: { server: 8 }, memory: { server: 29e9 } })
  })
})
