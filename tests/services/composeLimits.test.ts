import { describe, it, expect, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** A docker that never ends by itself */
const asked = vi.hoisted(() => [] as { cmd: string; timeout?: number }[])
vi.mock('node:child_process', async orig => {
  const real = await orig<typeof import('node:child_process')>()
  const { promisify } = await import('node:util')
  const exec = Object.assign(() => new EventEmitter(), { [promisify.custom]: (cmd: string, o: { timeout?: number } = {}) => {
    asked.push({ cmd, timeout: o.timeout })
    return (real.exec as unknown as { [promisify.custom]: (c: string, o: object) => Promise<unknown> })[promisify.custom]('sleep 30', o)
  } })
  return { ...real, exec }
})
const { composeCreate, composeDown, composeStart, composeUp, shellWithin } = await import('../../services/compose')
const { writeSandboxFileAtomic } = await import('../../services/sandboxFs')
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-limits-')), file = path.join(dir, 'docker-compose.yml')

describe('a docker compose that hangs', () => {
  it('ends with its time, and says so', async () => {
    fs.writeFileSync(file, 'services: {}')
    const sh = shellWithin(50)
    for (const work of [() => composeDown(file, { orphans: true, limitMs: 50 }), () => composeUp(file, 'missing', sh), () => composeCreate(file, sh.run), () => composeStart(file, sh.run)]) await expect(work()).rejects.toThrow(/did not end within 50 ms: Docker may hang/)
  })
  it('without a time of its own it has one too', async () => {
    asked.length = 0; void composeDown(file).catch(() => {})
    await vi.waitFor(() => expect(asked).toHaveLength(1)); expect(asked[0].timeout).toBeGreaterThan(0)
  })
})

it('a file written whole is on the disk, and its place in the folder too, before it answers', () => {
  const steps: string[] = [], names = new Map<number, string>(), open = fs.openSync, sync = fs.fsyncSync, rename = fs.renameSync
  vi.spyOn(fs, 'openSync').mockImplementation((...a) => { const fd = open(...a); names.set(fd, path.basename(String(a[0]))); return fd })
  vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => { steps.push(`sync ${names.get(fd)}`); sync(fd) })
  vi.spyOn(fs, 'renameSync').mockImplementation((a, b) => { steps.push('rename'); rename(a, b) })
  writeSandboxFileAtomic(dir, 'docker-compose.yml', 'services: {}\n', 0o644)
  expect(steps).toEqual(['sync docker-compose.yml.tmp', 'rename', ...(process.platform === 'win32' ? [] : [`sync ${path.basename(dir)}`])])
  vi.restoreAllMocks()
})
