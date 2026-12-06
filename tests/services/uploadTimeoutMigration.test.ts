import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

vi.mock('../../services/docker', () => ({ restartIfRunning: vi.fn() }))
import { restartIfRunning } from '../../services/docker'
import { frpsToml, withVhostTimeout } from '../../services/frpsApi'
import { migrateVhostTimeout } from '../../services/uploadTimeoutMigration'

const now = frpsToml('t', 'p')
const old = now.replace(/^vhostHTTPTimeout.*\n/m, '')
let dir: string
const file = () => path.join(dir, 'p9m-a', 'frps.toml')

beforeEach(() => {
  vi.mocked(restartIfRunning).mockReset()
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-timeout-'))
  fs.mkdirSync(path.join(dir, 'p9m-a'))
  fs.writeFileSync(file(), old)
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

describe('the time an app has to answer', () => {
  it('an older frps.toml becomes what a new sandbox gets; one with a timeout keeps it', () => {
    expect(old).not.toBe(now)
    expect(withVhostTimeout(old)).toBe(now)
    expect(withVhostTimeout(now)).toBeNull()
    expect(withVhostTimeout(now.replace('600', '30'))).toBeNull()
  })
  it('rewrites the file and restarts frps, once', async () => {
    expect(await migrateVhostTimeout(dir)).toEqual(['p9m-a'])
    expect(fs.readFileSync(file(), 'utf8')).toBe(now)
    expect(restartIfRunning).toHaveBeenCalledWith('p9m-a-frps')
    expect(await migrateVhostTimeout(dir)).toEqual([])
    expect(restartIfRunning).toHaveBeenCalledTimes(1)
  })
  it('a failed restart puts the file back, to be retried', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.mocked(restartIfRunning).mockRejectedValue(new Error('no docker'))
    expect(await migrateVhostTimeout(dir)).toEqual([])
    expect(fs.readFileSync(file(), 'utf8')).toBe(old)
  })
})
