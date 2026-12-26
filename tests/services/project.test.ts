import { describe, it, expect, vi, beforeEach } from 'vitest'

const calls: string[][] = []
let psOutput = ''
let exit = 0
/** Containers that hold a volume: id, p9m.helper label. Each `left` more tries, or until it is removed */
let holds: { id: string; kind: string; left: number }[] = []

vi.mock('node:child_process', async (orig) => {
  const actual = await orig<typeof import('node:child_process')>()
  const execFile = (cmd: string, args: string[], cb: (err: Error | null, res: { stdout: string; stderr: string }) => void) => {
    calls.push([cmd, ...args])
    if (args[0] === 'volume' && args[1] === 'rm') {
      holds = holds.filter(h => h.left-- > 0)
      if (holds.length) { cb(Object.assign(new Error('Command failed: docker volume rm'), { stderr: `Error response from daemon: remove ${args[2]}: volume is in use - [${holds[0].id}]` }), { stdout: '', stderr: '' }); return }
    }
    if (args[0] === 'rm') holds = holds.filter(h => !args.includes(h.id))
    if (args[0] === 'ps' && args.some(a => a.startsWith('volume='))) { cb(null, { stdout: holds.map(h => `${h.id} ${h.kind}\n`).join(''), stderr: '' }); return }
    cb(null, { stdout: args[0] === 'ps' || args[0] === 'volume' ? psOutput : '', stderr: '' })
  }
  // promisify uses the custom symbol when present; mimic child_process.execFile's { stdout, stderr } result
  ;(execFile as unknown as Record<symbol, unknown>)[Symbol.for('nodejs.util.promisify.custom')] =
    (cmd: string, args: string[]) => new Promise((resolve, reject) => execFile(cmd, args, (e, res) => e ? reject(e) : resolve(res)))
  // exportVolume: a docker run whose output is the tarball; here it only records its arguments and ends with 0
  const spawn = (cmd: string, args: string[]) => {
    calls.push([cmd, ...args])
    const { PassThrough } = require('node:stream') as typeof import('node:stream')
    const { EventEmitter } = require('node:events') as typeof import('node:events')
    const proc = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true })
    setImmediate(() => { proc.stdout.end(); proc.emit('close', exit) })
    return proc
  }
  return { ...actual, execFile, spawn }
})

vi.mock('../../services/selfContainer', () => ({ selfContainerId: () => 'me' }))
vi.mock('../../services/dockerClient', () => ({ dockerode: () => ({ getContainer: (id: string) => ({ inspect: async () => ({ Image: `sha256:image-of-${id}` }) }) }) }))

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { stopProjectContainers, removeProjectContainers, listProjectVolumes, nudgeTraefik, exportVolume, holdsDiskFile, removeVolume } from '../../services/project'

describe('project helpers', () => {
  beforeEach(() => { calls.length = 0; psOutput = ''; exit = 0; holds = [] })

  it('stops all containers carrying the compose project label', async () => {
    psOutput = 'aaa\nbbb\n'
    await stopProjectContainers('p9m-x')
    expect(calls).toEqual([
      ['docker', 'ps', '-aq', '--filter', 'label=com.docker.compose.project=p9m-x'],
      ['docker', 'stop', 'aaa', 'bbb']
    ])
  })

  it('does nothing when the project has no containers', async () => {
    await removeProjectContainers('p9m-x')
    expect(calls).toHaveLength(1)
  })

  it('force-removes leftover containers', async () => {
    psOutput = 'ccc\n'
    await removeProjectContainers('p9m-x')
    expect(calls[1]).toEqual(['docker', 'rm', '-f', 'ccc'])
  })

  it('nudges Traefik with a throwaway container (start/die events)', async () => {
    await nudgeTraefik()
    expect(calls).toEqual([['docker', 'run', '--rm', '--label', 'p9m.helper=nudge', '--network', 'none', 'ghcr.io/csakaszamok/alpine:3.22', 'true']])
  })

  it('lists project volumes by label', async () => {
    psOutput = 'p9m-x_docker_data \n\np9m-x_system p9m\np9m-y_system \n'
    // Not the one behind a VM's system folders: an archive or a backup would hold them twice. An admin's own `system` is as any other
    expect(await listProjectVolumes('p9m-x')).toEqual(['p9m-x_docker_data', 'p9m-y_system'])
  })

  it('a volume that a container of ours still holds: a measurement or an export left behind is ended, any other waited for', async () => {
    for (const kind of ['disk-usage', 'export', 'export-sparse']) {
      calls.length = 0; holds = [{ id: 'aaa', kind, left: 99 }]
      await removeVolume('p9m-x_docker_data')
      expect(calls.filter(c => c[1] === 'rm'), kind).toEqual([['docker', 'rm', '-f', 'aaa']])
    }
    for (const kind of ['restic', 'clone', '']) {
      calls.length = 0; holds = [{ id: 'bbb', kind, left: 2 }]
      await removeVolume('p9m-x_docker_data', 1)
      expect(calls.filter(c => c[1] === 'rm'), kind).toEqual([])
    }
    holds = [{ id: 'ccc', kind: 'clone', left: 99 }]
    await expect(removeVolume('p9m-x_docker_data', 1)).rejects.toThrow('docker volume rm'); expect(holds).toHaveLength(1)
  })

  it('exports a volume with tar, leaving out what it is told to', async () => {
    const dest = path.join(os.tmpdir(), `p9m-export-${process.pid}.tgz`)
    await exportVolume('p9m-a_docker_data', dest, ['./volumes/claude_secrets'])
    expect(calls.at(-1)!.slice(-7)).toEqual(['tar', 'czf', '-', '--exclude=./volumes/claude_secrets', '-C', '/data', '.'])
    expect(calls.at(-1)!.slice(0, 8)).toEqual(['docker', 'run', '--rm', '--init', '--log-driver', 'none', '--label', 'p9m.helper=export'])
    await exportVolume('p9m-a_frps', dest)
    expect(calls.at(-1)!.slice(-6)).toEqual(['tar', 'czf', '-', '-C', '/data', '.'])
  })

  // Its holes, up to the whole disk limit, were read and compressed: minutes
  it("exports a VM's disk file with GNU tar, without its holes, on Purgatorium's own image: nothing to pull", async () => {
    const dest = path.join(os.tmpdir(), `p9m-export-sparse-${process.pid}.tgz`)
    await exportVolume('p9m-a_docker_data', dest, ['./claude_secrets'], true)
    expect(calls).toEqual([['docker', 'run', '--rm', '--init', '--log-driver', 'none', '--pull', 'never', '--label', 'p9m.helper=export-sparse', '--user', '0:0', '--network', 'none', '-v', 'p9m-a_docker_data:/data:ro',
      '--entrypoint', 'tar', 'sha256:image-of-me', '--sparse', '-czf', '-', '--exclude=./claude_secrets', '-C', '/data', '.']])
  })

  it('a failed export names the volume, and leaves no file', async () => {
    exit = 2
    const dest = path.join(os.tmpdir(), `p9m-export-failed-${process.pid}.tgz`)
    await expect(exportVolume('p9m-a_docker_data', dest)).rejects.toThrow('export of volume p9m-a_docker_data failed: exit 2')
    expect(fs.existsSync(dest)).toBe(false)
    await expect(exportVolume('p9m-a_docker_data', '/no/such/folder/x.tgz')).rejects.toThrow(/p9m-a_docker_data failed: ENOENT/)
  })

  it("only a qemu sandbox's docker_data holds such a file: every other archive stays readable by any tar", () => {
    expect(holdsDiskFile('qemu', 'p9m-a_docker_data')).toBe(true)
    for (const [runtime, volume] of [['qemu', 'p9m-a_frps'], ['qemu', 'p9m-a_sandbox_srv'], ['sysbox', 'p9m-a_docker_data'], ['kata', 'p9m-a_docker_data'], ['sysbox-vm', 'p9m-a_system_var'], ['', 'p9m-a_docker_data'], [undefined, 'p9m-a_docker_data']] as const) {
      expect(holdsDiskFile(runtime, volume), `${runtime} ${volume}`).toBe(false)
    }
  })
})
