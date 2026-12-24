import { describe, it, expect, vi, beforeEach } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

vi.mock('../../services/docker', () => ({ containerLogLines: vi.fn(), containerEnv: vi.fn() }))
vi.mock('../../services/compose', () => ({ composeCreate: vi.fn().mockResolvedValue(undefined) }))
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-prune-'))
vi.mock('../../services/sandboxPaths', () => ({ sandboxParent: () => root, sandboxDir: () => null }))

import { parsePruneLine, freedBytes, lastPruneOf, pruneOf, keepLastPrune, sleepPruneOf, recreateIfSleepPruneChanged } from '../../services/sleepPrune'
import { containerLogLines, containerEnv } from '../../services/docker'
import { composeCreate } from '../../services/compose'

const A = '2026-12-10T10:00:00.123Z [p9m-prune] freed 9.8GB (images 8.1GB, build cache 1.7GB)'
const B = '2026-12-10T11:00:00Z [p9m-prune] off'
const dir = path.join(root, 'p9m-a')
const file = path.join(dir, 'last-prune.json')

beforeEach(() => {
  vi.mocked(containerLogLines).mockReset()
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
})

describe('parsePruneLine', () => {
  it('reads a prune line with its timestamp', () => {
    expect(parsePruneLine(A)).toEqual({ at: '2026-12-10T10:00:00.123Z', line: '[p9m-prune] freed 9.8GB (images 8.1GB, build cache 1.7GB)' })
    expect(parsePruneLine(B)).toEqual({ at: '2026-12-10T11:00:00Z', line: '[p9m-prune] off' })
  })
  it('ignores other lines', () => {
    expect(parsePruneLine('2026-12-10T10:00:00Z time="x" level=info msg="Daemon shutdown complete"')).toBeNull()
    expect(parsePruneLine('[p9m-prune] off')).toBeNull()
  })
})

describe('freedBytes', () => {
  it('what a "freed" line says, in decimal units as Docker prints them', () => {
    const of = (x: string) => freedBytes(`[p9m-prune] freed ${x} (images 1B, build cache 1B)`)
    expect([of('0B'), of('457kB'), of('1.2GB'), of('400MB'), of('2.5TB')]).toEqual([0, 457_000, 1_200_000_000, 400_000_000, 2_500_000_000_000])
  })
  it('null for a stop that cleaned nothing, and for a number it cannot read', () => {
    for (const l of ['[p9m-prune] off', '[p9m-prune] skipped: docker not running', '[p9m-prune] failed: timed out after 80s', '[p9m-prune] freed lots', '[p9m-prune] freed 1.2XB (images', `[p9m-prune] freed ${'9'.repeat(400)}GB (images`]) {
      expect(freedBytes(l), l).toBeNull()
    }
  })
})

describe('the total of what the cleanings freed', () => {
  const at = (h: number, freed: string) => `2026-12-10T${String(h).padStart(2, '0')}:00:00.5Z [p9m-prune] ${freed}`
  const freed = (x: string) => `freed ${x} (images 0B, build cache ${x})`
  const log = (...lines: string[]) => { vi.mocked(containerLogLines).mockResolvedValue(lines) }

  it('adds up every line of the log; off and failed stops add nothing', async () => {
    log(at(1, freed('1GB')), '2026-12-10T01:30:00Z noise', at(2, 'off'), at(3, freed('500MB')), at(4, 'failed: docker system df'))
    expect(await pruneOf('p9m-a')).toEqual({ last: { at: '2026-12-10T04:00:00.5Z', line: '[p9m-prune] failed: docker system df' }, total: { bytes: 1_500_000_000, since: '2026-12-10T01:00:00.5Z' } })
  })
  it('kept in the file, a line counts once however often it is read', async () => {
    log(at(1, freed('1GB')))
    await keepLastPrune('p9m-a')
    await keepLastPrune('p9m-a')
    expect((await pruneOf('p9m-a')).total?.bytes).toBe(1e9)
    log(at(1, freed('1GB')), at(2, freed('2GB')))
    expect((await pruneOf('p9m-a')).total?.bytes).toBe(3e9)
    await keepLastPrune('p9m-a')
    expect((await pruneOf('p9m-a')).total?.bytes).toBe(3e9)
  })
  it('goes on over a container made anew (deep sleep): its log is empty', async () => {
    log(at(1, freed('1GB')))
    await keepLastPrune('p9m-a')
    vi.mocked(containerLogLines).mockRejectedValue(new Error('no such container'))
    expect((await pruneOf('p9m-a')).total?.bytes).toBe(1e9)
    log(at(5, freed('4GB')))
    await keepLastPrune('p9m-a')
    expect(await pruneOf('p9m-a')).toMatchObject({ last: { at: '2026-12-10T05:00:00.5Z' }, total: { bytes: 5e9, since: '2026-12-10T01:00:00.5Z' } })
  })
  it('starts from the line an older version kept', async () => {
    fs.writeFileSync(file, JSON.stringify({ at: '2026-12-09T00:00:00Z', line: `[p9m-prune] ${freed('2GB')}` }))
    log(at(1, freed('1GB')))
    expect((await pruneOf('p9m-a')).total).toEqual({ bytes: 3e9, since: '2026-12-09T00:00:00Z' })
  })
  it('no cleaning that ran: no total', async () => {
    log(at(1, 'off'))
    expect((await pruneOf('p9m-a')).total).toBeNull()
    log()
    expect(await pruneOf('p9m-a')).toEqual({ last: null, total: null })
  })
  it('asks the log only from the last counted line on', async () => {
    log(at(1, freed('1GB')))
    await keepLastPrune('p9m-a')
    await pruneOf('p9m-a')
    expect(vi.mocked(containerLogLines).mock.lastCall).toEqual(['p9m-a', expect.any(Number), Math.floor(Date.parse('2026-12-10T01:00:00.5Z') / 1000)])
  })
  it('a file with a total that is no number: counted again from its line', async () => {
    fs.writeFileSync(file, JSON.stringify({ at: '2026-12-09T00:00:00Z', line: `[p9m-prune] ${freed('2GB')}`, total: { bytes: 'x' } }))
    log()
    expect((await pruneOf('p9m-a')).total?.bytes).toBe(2e9)
  })
})

describe('lastPruneOf', () => {
  it('is the later of two lines in the log', async () => {
    vi.mocked(containerLogLines).mockResolvedValue([A, '2026-12-10T10:30:00Z dockerd noise', B, '2026-12-10T11:00:01Z more noise'])
    expect((await lastPruneOf('p9m-a'))?.line).toBe('[p9m-prune] off')
  })
  it('the file when the log has lost the line from its tail; the log when it is newer', async () => {
    fs.writeFileSync(file, JSON.stringify({ at: '2026-12-09T00:00:00Z', line: '[p9m-prune] off' }))
    vi.mocked(containerLogLines).mockResolvedValue(['2026-12-10T10:30:00Z noise'])
    expect((await lastPruneOf('p9m-a'))?.at).toBe('2026-12-09T00:00:00Z')
    vi.mocked(containerLogLines).mockResolvedValue([A])
    expect((await lastPruneOf('p9m-a'))?.at).toBe('2026-12-10T10:00:00.123Z')
  })
  it('without a container: the kept file', async () => {
    vi.mocked(containerLogLines).mockRejectedValue(new Error('no such container'))
    fs.writeFileSync(file, JSON.stringify({ at: '2026-12-09T00:00:00Z', line: '[p9m-prune] off' }))
    expect(await lastPruneOf('p9m-a')).toEqual({ at: '2026-12-09T00:00:00Z', line: '[p9m-prune] off' })
  })
  it('neither: null', async () => {
    vi.mocked(containerLogLines).mockRejectedValue(new Error('no such container'))
    expect(await lastPruneOf('p9m-a')).toBeNull()
  })
})

describe('keepLastPrune', () => {
  it('writes the last prune line to last-prune.json', async () => {
    vi.mocked(containerLogLines).mockResolvedValue([A])
    await keepLastPrune('p9m-a')
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject(parsePruneLine(A)!)
  })
  it('gives up on a stuck engine after 3 s', async () => {
    vi.useFakeTimers()
    try {
      vi.mocked(containerLogLines).mockReturnValue(new Promise(() => {}))
      const done = keepLastPrune('p9m-a')
      await vi.advanceTimersByTimeAsync(3100)
      await expect(done).resolves.toBeUndefined()
    } finally { vi.useRealTimers() }
  })
  it('leaves an older file alone when the log has no prune line, and never throws', async () => {
    fs.writeFileSync(file, '{"at":"x","line":"old"}')
    vi.mocked(containerLogLines).mockResolvedValue(['2026-12-10T10:00:00Z noise'])
    await keepLastPrune('p9m-a')
    expect(fs.readFileSync(file, 'utf8')).toBe('{"at":"x","line":"old"}')
    vi.mocked(containerLogLines).mockRejectedValue(new Error('boom'))
    await expect(keepLastPrune('p9m-a')).resolves.toBeUndefined()
  })
})

describe('sleepPruneOf', () => {
  it('reads a map- or list-style environment of the sandbox service', () => {
    expect(sleepPruneOf('services:\n  sandbox:\n    environment:\n      SLEEP_PRUNE: "off"\n')).toBe('off')
    expect(sleepPruneOf('services:\n  sandbox:\n    environment:\n      - A=1\n      - SLEEP_PRUNE=on\n')).toBe('on')
  })
  it('is undefined without one', () => {
    expect(sleepPruneOf('services:\n  sandbox:\n    environment:\n      A: "1"\n')).toBeUndefined()
    expect(sleepPruneOf('services:\n  frps:\n    environment:\n      SLEEP_PRUNE: "on"\n')).toBeUndefined()
  })
})

describe('recreateIfSleepPruneChanged', () => {
  const composePath = path.join(dir, 'docker-compose.yml')
  const write = (v: string) => fs.writeFileSync(composePath, `services:\n  sandbox:\n    environment:\n      SLEEP_PRUNE: "${v}"\n`)
  beforeEach(() => { vi.mocked(containerEnv).mockReset(); vi.mocked(composeCreate).mockClear() })

  it('recreates a stopped container made with another setting than the file has', async () => {
    write('off')
    vi.mocked(containerEnv).mockResolvedValue({ running: false, env: ['A=1', 'SLEEP_PRUNE=on'] })
    await recreateIfSleepPruneChanged('p9m-a', composePath)
    expect(composeCreate).toHaveBeenCalledWith(composePath)
  })
  it('leaves it when they agree', async () => {
    write('on')
    vi.mocked(containerEnv).mockResolvedValue({ running: false, env: ['SLEEP_PRUNE=on'] })
    await recreateIfSleepPruneChanged('p9m-a', composePath)
    expect(composeCreate).not.toHaveBeenCalled()
  })
  it('never touches a running container, nor one that is not there', async () => {
    write('off')
    vi.mocked(containerEnv).mockResolvedValueOnce({ running: true, env: ['SLEEP_PRUNE=on'] }).mockResolvedValueOnce(null)
    await recreateIfSleepPruneChanged('p9m-a', composePath)
    await recreateIfSleepPruneChanged('p9m-a', composePath)
    expect(composeCreate).not.toHaveBeenCalled()
  })
  it('leaves a file without SLEEP_PRUNE alone, and never throws', async () => {
    fs.writeFileSync(composePath, 'services:\n  sandbox:\n    image: x\n')
    await recreateIfSleepPruneChanged('p9m-a', composePath)
    expect(containerEnv).not.toHaveBeenCalled()
    write('off')
    vi.mocked(containerEnv).mockResolvedValue({ running: false, env: [] })
    vi.mocked(composeCreate).mockRejectedValueOnce(new Error('boom'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(recreateIfSleepPruneChanged('p9m-a', composePath)).resolves.toBeUndefined()
    warn.mockRestore()
  })
})
