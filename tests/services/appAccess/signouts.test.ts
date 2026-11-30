import { describe, it, expect, beforeEach, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { recordSignOut, signedOutAt, _resetSignOuts } from '../../../services/appAccess/signouts'

describe('sign-outs (they end the app cookies)', () => {
  let file: string
  beforeEach(() => {
    file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'so-')), 'app-signouts.json')
    vi.stubEnv('APP_SIGNOUTS_FILE', file)
    _resetSignOuts()
  })
  it('none yet: null', () => { expect(signedOutAt('bob@example.com')).toBeNull() })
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
  it('a file that is not a map of numbers counts as none', () => {
    fs.writeFileSync(file, JSON.stringify(['x']))
    expect(signedOutAt('bob@example.com')).toBeNull()
    fs.writeFileSync(file, JSON.stringify({ 'bob@example.com': 'soon' }))
    _resetSignOuts()
    expect(signedOutAt('bob@example.com')).toBeNull()
  })
})
