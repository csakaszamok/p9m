import { describe, it, expect } from 'vitest'
import { backupConfig, backupWarnings, hideRepository } from '../../../services/backup/config'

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

  it('warns of a name in storage.env that docker-filter refuses: the name, never the value', () => {
    const file = 'AWS_ACCESS_KEY_ID=fine\nRESTIC_PASSWORD_COMMAND=cat /secret-value\nLD_PRELOAD=/secret-value\n'
    let read = ''
    const w = backupWarnings(on, p => { read = p; return file })
    expect(read).toBe('/app/backup/storage.env')
    expect(w).toHaveLength(1)
    expect(w[0]).toContain('RESTIC_PASSWORD_COMMAND, LD_PRELOAD')
    expect(w[0]).toContain('backup/storage.env')
    // Not with report or off
    expect(w[0]).toContain('while DOCKER_RULES is enforce')
    expect(w[0]).not.toMatch(/secret-value|AWS_ACCESS_KEY_ID/)
    expect(backupWarnings(on, () => 'AWS_ACCESS_KEY_ID=x\n')).toEqual([])
    expect(backupWarnings(on, () => null)).toEqual([])
    expect(backupWarnings({}, () => file)).toEqual([])
  })

  it('works without storage.env', () => {
    expect(backupConfig(on, () => null)?.env).toEqual({})
  })
})

describe('what owners may read', () => {
  const hidden = (repository: string, text: string) => hideRepository(text, { repository })
  it.each([
    ['s3:https://s3.eu.storage.io/corp-bucket/p9m', [
      'Stat: Head "https://s3.eu.storage.io/corp-bucket/p9m/config": dial tcp 203.0.113.7:443: i/o timeout',
      'lookup s3.eu.storage.io on 127.0.0.11:53: no such host',
      'Get "https://corp-bucket.s3.eu.storage.io/": EOF',
      'lookup corp-bucket.S3.EU.storage.io: no such host',
      'dial tcp [2001:db8::7]:443: connect: refused',
      'repository s3:https://s3.eu.storage.io/corp-bucket/p9m does not exist',
    ]],
    ['sftp:keeper@vault.corp.io:/srv/p9m-backups', ['ssh: connect to host vault.corp.io port 22: refused', 'keeper@vault.corp.io: denied', '/srv/p9m-backups/config: not found']],
    ['rest:https://u:pw@vault.corp.io:8000/x', ['Post "https://u:***@vault.corp.io:8000/x": EOF']],
    ['s3:s3.eu.storage.io/corp-bucket', ['lookup s3.eu.storage.io: no such host']],
    ['/mnt/corp-backups', ['bind source path does not exist: /mnt/corp-backups']],
  ])('not where the storage is: %s', (repository, texts) => {
    for (const text of texts) expect(hidden(repository, text)).not.toMatch(/storage\.io|corp|keeper|203|2001|127\.0|srv/i)
  })
  it('the rest of a message stays', () => {
    expect(hidden('s3:https://s3.eu.storage.io/backup', 'The backup storage cannot be reached: Head "https://s3.eu.storage.io/backup/config": EOF. The sandbox did not start again: no room'))
      .toBe('The backup storage cannot be reached: Head "…": EOF. The sandbox did not start again: no room')
    expect(hidden('s3:https://s3.eu.storage.io/b', 'This backup needs the sandbox image 0.21.0 or newer')).toBe('This backup needs the sandbox image 0.21.0 or newer')
    expect(hidden('/', 'a/b')).toBe('a/b')
  })
})
