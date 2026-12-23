import { beforeEach, describe, expect, it, vi } from 'vitest'
import { PassThrough } from 'node:stream'
import { tarFile } from '../../../services/tar'

const docker = vi.hoisted(() => ({
  execRun: vi.fn(async (_name: string, _cmd: string[]) => ({ code: 0, stdout: '', stderr: '' })),
  archiveOf: vi.fn(), putArchiveTo: vi.fn(async () => {}), openShell: vi.fn(),
}))
vi.mock('../../../services/docker', () => docker)
const vm = vi.hoisted(() => ({ on: false }))
vi.mock('../../../services/capabilities', () => ({ hasDocker: () => !vm.on, capabilitiesOf: () => ({ docker: !vm.on }) }))
vi.mock('../../../services/sandbox', () => ({ sandboxService: {} }))
vi.mock('../../../services/wake', () => ({ primeSablierSession: vi.fn(async () => {}) }))
const { executor } = await import('../../../services/executor')
const { runTerminal } = await import('../../../services/terminalSession')

const admin = { sub: 'admin', role: 'admin', via: 'admin-token' } as const
const A = 'p9m-a'
beforeEach(() => { vi.clearAllMocks(); vm.on = false; docker.execRun.mockImplementation(async () => ({ code: 0, stdout: '', stderr: '' })) })

describe('files', () => {
  it('a download: its kind, its size and its bytes', async () => {
    docker.execRun.mockResolvedValueOnce({ code: 0, stdout: 'regular file\t3\n', stderr: '' })
    docker.archiveOf.mockResolvedValueOnce((async function* () { yield tarFile('x.txt', Buffer.from('abc')) })())
    const { body, ...d } = await executor().download(admin, A, '/root/x.txt')
    expect(d).toEqual({ kind: 'file', size: 3 })
    const parts: Uint8Array[] = []
    for await (const c of body) parts.push(Buffer.from(c))
    expect(Buffer.concat(parts).toString()).toBe('abc')
  })
  it('list, text, mkdir, remove and upload reach the sandbox', async () => {
    docker.execRun.mockResolvedValueOnce({ code: 0, stdout: 'regular file\t3\t0\tx.txt\n', stderr: '' })
    expect(await executor().call(admin, 'files.list', { name: A, path: '/root' })).toEqual([{ name: 'x.txt', type: 'file', size: 3, mtime: '1970-01-01T00:00:00.000Z' }])
    docker.execRun.mockResolvedValueOnce({ code: 0, stdout: 'regular file\t3\n', stderr: '' })
    docker.archiveOf.mockResolvedValueOnce((async function* () { yield tarFile('x.txt', Buffer.from('abc')) })())
    expect(await executor().call(admin, 'files.readText', { name: A, path: '/root/x.txt' })).toEqual({ text: 'abc' })
    await executor().call(admin, 'files.mkdir', { name: A, path: '/srv/data' })
    expect(docker.execRun).toHaveBeenLastCalledWith(A, ['mkdir', '-p', '--', '/srv/data'])
    await executor().call(admin, 'files.remove', { name: A, path: '/srv/data' })
    expect(docker.execRun).toHaveBeenLastCalledWith(A, ['rm', '-rf', '--', '/srv/data'])
    await executor().upload(admin, A, '/root/x.txt', Buffer.from('abc'))
    expect(docker.putArchiveTo).toHaveBeenCalledWith(A, '/root', tarFile('x.txt', Buffer.from('abc')))
  })
  it('a path outside the kept folders never reaches the sandbox, whatever the web looked at', async () => {
    const only = /^Only \/root, \/home, \/srv and \/opt are kept/
    for (const path of ['/etc', '/root/../etc/shadow', 'root']) {
      for (const op of ['files.list', 'files.readText', 'files.mkdir', 'files.remove'] as const) await expect(executor().call(admin, op, { name: A, path }), `${op} ${path}`).rejects.toThrow(only)
      await expect(executor().download(admin, A, path)).rejects.toThrow(only)
      await expect(executor().upload(admin, A, path, Buffer.from('x'))).rejects.toThrow(only)
    }
    for (const f of Object.values(docker)) expect(f).not.toHaveBeenCalled()
  })
  it('a VM shows its /etc', async () => {
    vm.on = true
    expect(await executor().call(admin, 'files.list', { name: A, path: '/etc' })).toEqual([])
  })
})

it('the terminal: a shell through the executor, its output and its size', async () => {
  const stream = new PassThrough()
  const resize = vi.fn(async () => {}), kill = vi.fn(async () => {})
  docker.openShell.mockResolvedValueOnce({ stream, resize, kill, exitCode: async () => 0 })
  const sent: Array<Record<string, unknown>> = []
  const on: Record<string, (d: string) => void> = {}
  const ws = { send: (d: string) => { sent.push(JSON.parse(d)) }, close: () => {}, on: (ev: string, f: (d: never) => void) => { on[ev] = f as never } }
  await runTerminal(ws as never, A, { openContainerShell: vi.fn(), state: async () => ({ status: 'running' }), openShell: (n, cols, rows) => executor().shell(admin, n, { cols, rows }) })
  expect(docker.openShell).toHaveBeenCalledWith(A, 80, 24)
  stream.push('hi')
  await vi.waitFor(() => expect(sent).toContainEqual({ type: 'output', data: 'hi' }))
  on.message(JSON.stringify({ type: 'resize', cols: 100, rows: 30 }))
  expect(resize).toHaveBeenCalledWith(100, 30)
  on.close('')
  expect(kill).toHaveBeenCalled()
  expect(stream.destroyed).toBe(true)
})
