import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { forgetSandboxDir } from '../../../services/sandboxPaths'
import { copiedFolderWarnings } from '../../../services/executor/copiedFolders'

const gated = (ip: string) => `services:\n  egress:\n    networks:\n      egress-net:\n        ipv4_address: ${ip}\n`

describe('sandbox folders copied by hand', () => {
  let top: string
  const make = (rel: string, given: string, compose: string, backupId?: string) => {
    const dir = path.join(top, rel)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'instance-name'), `${given}\n`); fs.writeFileSync(path.join(dir, 'docker-compose.yml'), compose)
    if (backupId) fs.writeFileSync(path.join(dir, 'backup.json'), JSON.stringify({ backupId, enabled: true, enabledAt: '2026-12-01T00:00:00Z', schedule: { every: 'day', at: '03:00' }, backups: [] }))
  }
  beforeEach(() => { top = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-copied-')); vi.stubEnv('SANDBOXES_DIR', top); forgetSandboxDir() })
  afterEach(() => { vi.unstubAllEnvs(); forgetSandboxDir(); fs.rmSync(top, { recursive: true, force: true }) })

  it('the same gateway address: names both, what it stops, and which one has to go', () => {
    make('admin/p9m-shop', 'shop', gated('10.214.1.0')); make('admin/p9m-shop-old', 'shop', gated('10.214.1.0'))
    const said = copiedFolderWarnings()
    expect(said).toHaveLength(1)
    expect(said[0]).toMatch(/^WARNING: opt\/sandboxes\/admin\/p9m-shop-old is a copy of opt\/sandboxes\/admin\/p9m-shop.*outgoing traffic.*short app names.*[Mm]ove opt\/sandboxes\/admin\/p9m-shop-old out of opt\/sandboxes/)
  })
  it('without a gateway the backups tell it; the traffic is not stopped then', () => {
    make('admin/p9m-shop', 'shop', 'services: {}\n', 'a'.repeat(32)); make('bob/p9m-shop2', 'shop', 'services: {}\n', 'a'.repeat(32))
    const said = copiedFolderWarnings()
    expect(said).toHaveLength(1)
    expect(said[0]).toContain('opt/sandboxes/bob/p9m-shop2 is a copy of opt/sandboxes/admin/p9m-shop')
    expect(said[0]).not.toContain('traffic')
  })
  it('no false alarm: a clone or a restore (its own name and address), one name with two owners, a file that cannot be read', () => {
    make('admin/p9m-shop', 'shop', gated('10.214.1.0'), 'a'.repeat(32))
    make('admin/p9m-shop-copy', 'shop-copy', gated('10.214.1.1')); make('admin/p9m-shop-back', 'shop-back', gated('10.214.1.2'), 'a'.repeat(32))
    make('bob/p9m-shop', 'shop', gated('10.214.1.3'))
    make('admin/p9m-odd', 'shop', '{ not: [yaml'); fs.writeFileSync(path.join(top, 'admin/p9m-odd/backup.json'), '{')
    expect(copiedFolderWarnings()).toEqual([])
  })
})
