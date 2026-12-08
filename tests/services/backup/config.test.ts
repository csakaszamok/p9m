import { describe, it, expect } from 'vitest'
import { backupConfig, backupWarnings } from '../../../services/backup/config'

const on = { BACKUP_REPOSITORY: 's3:x', BACKUP_PASSWORD: 'p' }

describe('backupConfig', () => {
  it('is off without a repository', () => {
    expect(backupConfig({})).toBeNull()
    expect(backupWarnings({})).toEqual([])
  })

  it('is off, and says so, without a password', () => {
    expect(backupConfig({ BACKUP_REPOSITORY: 's3:x' })).toBeNull()
    expect(backupWarnings({ BACKUP_REPOSITORY: 's3:x' })[0]).toContain('BACKUP_PASSWORD')
  })

  it('has defaults', () => {
    expect(backupConfig(on, () => null)).toMatchObject({
      repository: 's3:x', password: 'p', minIntervalMs: 86_400_000, keep: 7, keepDeletedMs: 30 * 86_400_000, maxStopMs: 1_800_000, env: {},
    })
  })

  it('reads the settings', () => {
    const c = backupConfig({ ...on, BACKUP_MIN_INTERVAL: '12h', BACKUP_KEEP: '3', BACKUP_KEEP_DELETED: '7d', BACKUP_MAX_STOP: '10m' }, () => null)
    expect(c).toMatchObject({ minIntervalMs: 43_200_000, keep: 3, keepDeletedMs: 7 * 86_400_000, maxStopMs: 600_000 })
  })

  it('falls back to the default for an invalid value, and warns without repeating the value', () => {
    const env = { ...on, BACKUP_KEEP: 'many', BACKUP_MAX_STOP: '0m' }
    expect(backupConfig(env, () => null)).toMatchObject({ keep: 7, maxStopMs: 1_800_000 })
    const w = backupWarnings(env).join('\n')
    expect(w).toContain('BACKUP_KEEP')
    expect(w).toContain('BACKUP_MAX_STOP')
    expect(w).not.toContain('many')
  })

  it('reads the storage credentials from backup/storage.env', () => {
    let read = ''
    const c = backupConfig(on, p => { read = p; return '# storage\nAWS_ACCESS_KEY_ID=abc\n\nAWS_SECRET_ACCESS_KEY="s=ecret"\nnot a line\n' })
    expect(read).toBe('/app/backup/storage.env')
    expect(c?.env).toEqual({ AWS_ACCESS_KEY_ID: 'abc', AWS_SECRET_ACCESS_KEY: 's=ecret' })
  })

  it('works without storage.env', () => {
    expect(backupConfig(on, () => null)?.env).toEqual({})
  })
})
