import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import { gcDue, checkRegistryGc } from '../../services/registryGc'
import { tempAuditLog } from '../helpers/auditLog'

describe('gcDue', () => {
  it('runs once a week, also across restarts (the last run is remembered)', () => {
    const week = 7 * 24 * 3600_000, now = Date.parse('2026-10-10T03:00:00Z')
    expect(gcDue(null, now)).toBe(true)
    expect(gcDue(new Date(now - week + 3600_000).toISOString(), now)).toBe(false)
    expect(gcDue(new Date(now - week - 1).toISOString(), now)).toBe(true)
  })
})

describe('registry.gc in the audit log', () => {
  let log: ReturnType<typeof tempAuditLog>
  beforeEach(() => {
    log = tempAuditLog()
    fs.rmSync(process.env.REGISTRY_GC_FILE!, { force: true })
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => { log.close(); vi.restoreAllMocks() })
  const docker = (start: () => Promise<unknown>) => ({
    listContainers: vi.fn(async () => [{ Id: 'reg' }]),
    getContainer: vi.fn(() => ({ exec: vi.fn(async () => ({ start: vi.fn(start) })) })),
  })

  it('started: ok, system', async () => {
    await checkRegistryGc(docker(async () => {}) as never)
    const [ev] = await log.events()
    expect(ev).toMatchObject({ action: 'registry.gc', outcome: 'ok', channel: 'system', actor: { sub: 'system' } })
  })
  it('failed to start: failed; not due: nothing', async () => {
    await checkRegistryGc(docker(async () => { throw new Error('no exec') }) as never)
    fs.writeFileSync(process.env.REGISTRY_GC_FILE!, JSON.stringify({ last_run: new Date().toISOString() }))
    await checkRegistryGc(docker(async () => {}) as never)
    expect((await log.events()).map(e => [e.action, e.outcome])).toEqual([['registry.gc', 'failed']])
  })
})
