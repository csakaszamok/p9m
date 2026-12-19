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
    setView('Anna@Example.com', 'simple', 'admin', f)
    expect(viewOf('anna@example.com', 'admin', f)).toBe('simple')
    expect(viewOf('peter@example.com', 'admin', f)).toBe('advanced')
  })
  it('a user is always in Simple, whatever they chose once, and cannot switch', () => {
    const f = file()
    setView('anna@example.com', 'advanced', 'admin', f)
    expect(viewOf('anna@example.com', 'user', f)).toBe('simple')
    expect(canSwitchView('user')).toBe(false)
    expect(canSwitchView('admin')).toBe(true)
  })
  it('USER_CONSOLE=advanced: a user may switch, and starts in Simple whatever they chose before 0.13.0', () => {
    const f = file()
    const env = { USER_CONSOLE: 'advanced' }
    expect(canSwitchView('user', env)).toBe(true)
    expect(canSwitchView('user', { USER_CONSOLE: 'true' })).toBe(false)
    setView('anna@example.com', 'advanced', 'admin', f) // as it was kept before 0.13.0
    expect(viewOf('anna@example.com', 'user', f, env)).toBe('simple')
    setView('Anna@Example.com', 'advanced', 'user', f)
    expect(viewOf('anna@example.com', 'user', f, env)).toBe('advanced')
    // Back to true: Simple again, the choice kept for later
    expect(viewOf('anna@example.com', 'user', f, { USER_CONSOLE: 'true' })).toBe('simple')
    setView('anna@example.com', 'simple', 'user', f)
    expect(viewOf('anna@example.com', 'user', f, env)).toBe('simple')
    // An admin's choice and a user's are kept apart (OIDC_ADMIN_EMAILS can make the one the other)
    expect(viewOf('anna@example.com', 'admin', f)).toBe('advanced')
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
    setView('anna@example.com', 'advanced', 'admin', f)
    setTheme('anna@example.com', 'light', f)
    setView('anna@example.com', 'simple', 'admin', f)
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
