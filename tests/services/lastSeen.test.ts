import { describe, it, expect, vi, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { rememberLastSeen, lastSeen, _resetLastSeen } from '../../services/lastSeen'
import { setExecutorForTests } from '../../services/executor'
import { createInProcessExecutor } from '../../services/executor/inProcess'

afterEach(() => { setExecutorForTests(null); _resetLastSeen(); vi.restoreAllMocks() })
const flush = () => new Promise(r => setTimeout(r, 20))
import { rememberedTcpPorts } from '../../services/tcpNames'

describe('lastSeen', () => {
  it('keeps a value in <what>.json in the sandbox directory and reads it back; null before', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-lastseen-'))
    expect(lastSeen(dir, 'tcp')).toBeNull()
    rememberLastSeen(dir, 'tcp', [{ host: 'a-db-tcp.lvh.me', port: 5432, privatePort: 5432 }])
    // At once from memory; the file is the executor's to write
    expect(lastSeen(dir, 'tcp')).toEqual([{ host: 'a-db-tcp.lvh.me', port: 5432, privatePort: 5432 }])
    expect(lastSeen(dir, 'tcp')).toEqual([{ host: 'a-db-tcp.lvh.me', port: 5432, privatePort: 5432 }])
  })

  it("the executor writes it into the sandbox's folder, once per change, as the system's last-seen task", async () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-lastseen-'))
    const calls: unknown[][] = []
    setExecutorForTests({ call: async (...a: unknown[]) => { calls.push(a); return null } } as never)
    rememberLastSeen(path.join(parent, 'p9m-a'), 'apps', [{ url: 'a.lvh.me' }])
    rememberLastSeen(path.join(parent, 'p9m-a'), 'apps', [{ url: 'a.lvh.me' }])
    await flush()
    expect(calls).toEqual([[{ sub: 'system', role: 'system', via: 'system', task: 'last-seen' }, 'sandbox.remember', { name: 'p9m-a', what: 'apps', value: [{ url: 'a.lvh.me' }] }]])
  })

  it('a send that failed is sent again with the next call (said once)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    let n = 0
    setExecutorForTests({ call: async () => { if (++n === 1) throw new Error('down'); return null } } as never)
    const dir = path.join(os.tmpdir(), 'p9m-a')
    rememberLastSeen(dir, 'hub', { x: 1 }); await flush()
    rememberLastSeen(dir, 'hub', { x: 1 }); await flush()
    expect(n).toBe(2)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('the in-process executor writes the file in the sandbox folder (sandbox.remember)', async () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-lastseen-'))
    fs.mkdirSync(path.join(parent, 'p9m-a'))
    vi.stubEnv('SANDBOXES_DIR', parent)
    const exec = createInProcessExecutor()
    await exec.call({ sub: 'system', role: 'system', via: 'system', task: 'last-seen' }, 'sandbox.remember', { name: 'p9m-a', what: 'tcp', value: [1] })
    vi.unstubAllEnvs()
    expect(JSON.parse(fs.readFileSync(path.join(parent, 'p9m-a', 'tcp.json'), 'utf8'))).toEqual([1])
  })

  it('a gone directory is no error', () => {
    expect(() => rememberLastSeen(path.join(os.tmpdir(), 'p9m-no-such-dir', 'x'), 'apps', [])).not.toThrow()
  })

  it('rememberedTcpPorts: only well-formed entries', () => {
    setExecutorForTests({ call: async () => null } as never)
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-lastseen-'))
    fs.mkdirSync(path.join(parent, 'p9m-db'))
    expect(rememberedTcpPorts('p9m-db', parent)).toBeNull()
    rememberLastSeen(path.join(parent, 'p9m-db'), 'tcp', [{ host: 'db-tcp.lvh.me', port: 5432, privatePort: 5432 }, { nope: 1 }])
    expect(rememberedTcpPorts('p9m-db', parent)).toEqual([{ host: 'db-tcp.lvh.me', port: 5432, privatePort: 5432 }])
  })
})
