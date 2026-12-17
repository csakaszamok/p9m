import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { viewOf, setView, canSwitchView, themeOf, setTheme } from '../../services/userPrefs'

const file = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'prefs-')), 'prefs.json')

describe('the Simple / Advanced view', () => {
  it('is Simple for a user and Advanced for the admin until they choose', () => {
    const f = file()
    expect(viewOf('anna@example.com', 'user', f)).toBe('simple')
    expect(viewOf('admin', 'admin', f)).toBe('advanced')
  })
  it('remembers the choice of each admin (by e-mail, any case)', () => {
    const f = file()
    setView('Anna@Example.com', 'simple', f)
    expect(viewOf('anna@example.com', 'admin', f)).toBe('simple')
    expect(viewOf('peter@example.com', 'admin', f)).toBe('advanced')
  })
  it('a user is always in Simple, whatever they chose once, and cannot switch', () => {
    const f = file()
    setView('anna@example.com', 'advanced', f)
    expect(viewOf('anna@example.com', 'user', f)).toBe('simple')
    expect(canSwitchView('user')).toBe(false)
    expect(canSwitchView('admin')).toBe(true)
  })
})

describe('the light / dark theme', () => {
  it('none until they choose (the browser decides), then each account’s own (by e-mail, any case)', () => {
    const f = file()
    expect(themeOf('anna@example.com', f)).toBeNull()
    setTheme('Anna@Example.com', 'light', f)
    setTheme('admin', 'dark', f)
    expect(themeOf('anna@example.com', f)).toBe('light')
    expect(themeOf('admin', f)).toBe('dark')
    expect(themeOf('peter@example.com', f)).toBeNull()
  })
  it('kept apart from the view: changing one leaves the other', () => {
    const f = file()
    setView('anna@example.com', 'advanced', f)
    setTheme('anna@example.com', 'light', f)
    setView('anna@example.com', 'simple', f)
    expect(themeOf('anna@example.com', f)).toBe('light')
    expect(viewOf('anna@example.com', 'admin', f)).toBe('simple')
  })
  it('system forgets the choice: the browser decides again', () => {
    const f = file()
    setTheme('anna@example.com', 'dark', f)
    setTheme('anna@example.com', 'system', f)
    expect(themeOf('anna@example.com', f)).toBeNull()
  })
})
