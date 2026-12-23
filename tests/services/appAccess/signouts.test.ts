import { describe, it, expect, beforeEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { recordSignOut, recordSignOutAll, signedOutAt, _resetSignOuts } from '../../../services/appAccess/signouts'

describe('sign-outs (they end the app cookies)', () => {
  let file: string
  beforeEach(() => {
    file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'so-')), 'app-signouts.json')
    vi.stubEnv('APP_SIGNOUTS_FILE', file)
    _resetSignOuts()
  })
  it('none yet: null', () => { expect(signedOutAt('bob@example.com')).toBeNull() })
  it('everyone: the later of the two dates counts, it never goes back, and it is kept', () => {
    recordSignOut('bob@example.com', 1000)
    recordSignOutAll(2000)
    expect([signedOutAt('bob@example.com'), signedOutAt('ann@example.com')]).toEqual([2000, 2000])
    recordSignOutAll(1500)
    recordSignOut('bob@example.com', 3000)
    _resetSignOuts()
    expect([signedOutAt('bob@example.com'), signedOutAt('ann@example.com')]).toEqual([3000, 2000])
  })
  it('everyone: says whether it could be kept; it counts until a restart either way', () => {
    expect(recordSignOutAll(1000)).toBe(true)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.stubEnv('APP_SIGNOUTS_FILE', path.join(file, 'not-a-folder', 'x.json'))
    expect(recordSignOutAll(2000)).toBe(false)
    expect(signedOutAt('ann@example.com')).toBe(2000)
    vi.restoreAllMocks()
  })
  it('recorded per user, whatever the case; kept in the file', () => {
    recordSignOut('Bob@Example.com', 1000)
    expect(signedOutAt('bob@example.com')).toBe(1000)
    expect(signedOutAt('ann@example.com')).toBeNull()
    _resetSignOuts()
    expect(signedOutAt('BOB@example.com')).toBe(1000)
    recordSignOut('bob@example.com', 2000)
    expect(signedOutAt('bob@example.com')).toBe(2000)
  })
  it('a corrupt file counts as none, recording still works, and the corrupt one is kept aside (not overwritten)', () => {
    fs.writeFileSync(file, 'not json')
    expect(signedOutAt('bob@example.com')).toBeNull()
    recordSignOut('bob@example.com', 3000)
    _resetSignOuts()
    expect(signedOutAt('bob@example.com')).toBe(3000)
    expect(fs.readFileSync(`${file}.corrupt`, 'utf8')).toBe('not json')
  })
  it('a sign-out older than a Purgatorium sign-in can last (7 days) is dropped at the next one: nothing it ends is still valid', () => {
    const day = 24 * 3600 * 1000
    recordSignOut('old@example.com', 0)
    recordSignOut('recent@example.com', 2 * day)
    recordSignOut('bob@example.com', 7 * day + 1)
    expect(signedOutAt('old@example.com')).toBeNull()
    expect(signedOutAt('recent@example.com')).toBe(2 * day)
    expect(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))).sort()).toEqual(['bob@example.com', 'recent@example.com'])
  })
  it('a file that is not a map of numbers counts as none', () => {
    fs.writeFileSync(file, JSON.stringify(['x']))
    expect(signedOutAt('bob@example.com')).toBeNull()
    fs.writeFileSync(file, JSON.stringify({ 'bob@example.com': 'soon' }))
    _resetSignOuts()
    expect(signedOutAt('bob@example.com')).toBeNull()
  })
})
