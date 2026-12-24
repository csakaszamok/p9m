import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import yaml from 'js-yaml'

vi.mock('../../services/compose', () => ({ composeUpService: vi.fn().mockResolvedValue(undefined) }))
vi.mock('../../services/project', () => ({ nudgeTraefik: vi.fn().mockResolvedValue(undefined) }))

import { readSleepSettings, withSleepSettings, validateSleepSettings, composeDeepSleepAfter, sleepSettingsOf, normalizeIdleTimeout, normalizeDeepSleepAfter, sessionDurationOf } from '../../services/sleepSettings'
import { updateSleepSettings } from '../../services/executor/settings'
import { fileTurn } from '../../services/executor/moveState'
import { removeOnce } from '../../services/removing'
import { composeUpService } from '../../services/compose'
import { nudgeTraefik } from '../../services/project'

const NAME = 'p9m-a1'
const IDLE = `traefik.http.middlewares.sablier-${NAME}.plugin.sablier.sessionDuration`
const compose = (idle = '30m', deep = '7d') => yaml.dump({
  services: {
    sandbox: { image: 'dind', labels: { 'p9m.name': NAME, 'p9m.deep_sleep_after': deep } },
    frps: { image: 'frps' },
    socat: { image: 'socat', labels: { [IDLE]: idle, 'traefik.enable': 'true' } }
  }
}, { lineWidth: -1 })

function tempCompose(text = compose()): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ldr-sleep-'))
  const file = `${dir}/docker-compose.yml`
  fs.writeFileSync(file, text)
  return file
}

describe('readSleepSettings / withSleepSettings', () => {
  it('reads both values from the compose labels', () => {
    expect(readSleepSettings(compose('45m', 'off'), NAME)).toEqual({ idle_timeout: '45m', deep_sleep_after: 'off' })
  })

  it('rewrites only the given value and keeps everything else', () => {
    const out = withSleepSettings(compose(), NAME, { deep_sleep_after: '14d' })
    expect(readSleepSettings(out, NAME)).toEqual({ idle_timeout: '30m', deep_sleep_after: '14d' })
    const doc = yaml.load(out) as { services: Record<string, { image: string; labels?: Record<string, string> }> }
    expect(doc.services.socat.labels?.['traefik.enable']).toBe('true')
    expect(doc.services.frps.image).toBe('frps')
  })

  it('refuses a compose file without the sleep labels', () => {
    expect(() => withSleepSettings(yaml.dump({ services: { sandbox: {} } }), NAME, { idle_timeout: '1h' })).toThrow(/cannot be changed/)
  })
})

describe('validateSleepSettings', () => {
  it('accepts the create-time formats', () => {
    expect(validateSleepSettings({ idle_timeout: '45m', deep_sleep_after: 'off' })).toEqual({ idle_timeout: '45m', deep_sleep_after: 'off' })
    expect(validateSleepSettings({ deep_sleep_after: '12h' })).toEqual({ deep_sleep_after: '12h' })
  })

  it('rejects bad values, unknown shapes and an empty change', () => {
    expect(validateSleepSettings({ idle_timeout: '0m' })).toMatch(/idle_timeout/)
    expect(validateSleepSettings({ idle_timeout: '2w' })).toMatch(/idle_timeout/)
    expect(validateSleepSettings({ idle_timeout: '1d' })).toEqual({ idle_timeout: '24h' })
    expect(validateSleepSettings({ deep_sleep_after: '10s' })).toMatch(/deep_sleep_after/)
    expect(validateSleepSettings({})).toMatch(/nothing to change/)
    expect(validateSleepSettings(null)).toMatch(/JSON object/)
  })
})

describe('updateSleepSettings', () => {
  it('whose delete began while it waited for its turn: nothing is changed or started', async () => {
    const file = tempCompose(), before = fs.readFileSync(file, 'utf8')
    let done = () => {}, go = () => {}
    const wait = new Promise<void>(r => { go = r }), turn = fileTurn(NAME, () => wait), change = updateSleepSettings(NAME, 'running', { idle_timeout: '1h' }, file)
    const gone = removeOnce(NAME, () => new Promise<string>(r => { done = () => r('') }))
    go(); await turn
    await expect(change).rejects.toThrow('is being deleted')
    done(); await gone
    expect(fs.readFileSync(file, 'utf8')).toBe(before); expect(composeUpService).not.toHaveBeenCalled()
  })
  beforeEach(() => { vi.clearAllMocks() })
  afterEach(() => { vi.unstubAllEnvs() })

  // socat is removed before the new one is made: refused by docker-filter then, the sandbox has none any more
  it('a sandbox whose socat could not be made again: neither its file nor a container changes', async () => {
    vi.stubEnv('HOST_DOMAIN', 'example.com'); vi.stubEnv('APPS_DOMAIN', ''); vi.stubEnv('UI_HOST', 'a1-x.example.com')
    for (const status of ['running', 'exited']) {
      const file = tempCompose()
      await expect(updateSleepSettings(NAME, status, { idle_timeout: '1h' }, file), status).rejects.toThrow(/could not be made again.*a1-x\.example\.com/)
      expect(fs.readFileSync(file, 'utf8')).toBe(compose())
    }
    expect(composeUpService).not.toHaveBeenCalled()
    expect(nudgeTraefik).not.toHaveBeenCalled()
    // Nothing is removed for these
    expect((await updateSleepSettings(NAME, 'running', { deep_sleep_after: '1d' }, tempCompose())).settings.deep_sleep_after).toBe('1d')
    expect((await updateSleepSettings(NAME, 'deep_sleep', { idle_timeout: '1h' }, tempCompose())).settings.idle_timeout).toBe('1h')
  })

  it('a running sandbox: recreates and starts only socat when the sleep time changes', async () => {
    const file = tempCompose()
    const result = await updateSleepSettings(NAME, 'running', { idle_timeout: '1h' }, file)
    expect(result.settings).toEqual({ idle_timeout: '1h', deep_sleep_after: '7d' })
    expect(readSleepSettings(fs.readFileSync(file, 'utf8'), NAME).idle_timeout).toBe('1h')
    expect(composeUpService).toHaveBeenCalledWith(file, 'socat', true)
    expect(nudgeTraefik).toHaveBeenCalled()
  })

  it('an asleep sandbox: recreates socat without starting it', async () => {
    const file = tempCompose()
    await updateSleepSettings(NAME, 'exited', { idle_timeout: '1h' }, file)
    expect(composeUpService).toHaveBeenCalledWith(file, 'socat', false)
  })

  it('a deep-sleeping sandbox, or only the deep sleep time: touches no container', async () => {
    await updateSleepSettings(NAME, 'deep_sleep', { idle_timeout: '1h' }, tempCompose())
    await updateSleepSettings(NAME, 'running', { deep_sleep_after: '1d' }, tempCompose())
    expect(composeUpService).not.toHaveBeenCalled()
  })

  // A running session keeps the expiry it was opened with (e.g. 10 years while sleep was off) until a request renews it
  it('a running sandbox with a new sleep time: its session is to be renewed, else not', async () => {
    const renew = async (status: string, changes: object) => (await updateSleepSettings(NAME, status, changes, tempCompose())).renew
    expect(await renew('running', { idle_timeout: '1h' })).toBe(true)
    expect(await renew('running', { idle_timeout: '30m' })).toBe(false)
    expect(await renew('exited', { idle_timeout: '2h' })).toBe(false)
    expect(await renew('running', { deep_sleep_after: '1d' })).toBe(false)
  })

  it('an unchanged sleep time touches no container', async () => {
    await updateSleepSettings(NAME, 'running', { idle_timeout: '30m' }, tempCompose())
    expect(composeUpService).not.toHaveBeenCalled()
  })
})

describe('composeDeepSleepAfter', () => {
  it('reads the value from the compose file, undefined when there is none', () => {
    expect(composeDeepSleepAfter(NAME, tempCompose(compose('30m', '3d')))).toBe('3d')
    expect(composeDeepSleepAfter(NAME, '/nonexistent/docker-compose.yml')).toBeUndefined()
  })
})

describe('sleepSettingsOf', () => {
  it('reads both settings from the compose file, {} when there is none', () => {
    expect(sleepSettingsOf(NAME, tempCompose(compose('45m', '3d')))).toEqual({ idle_timeout: '45m', deep_sleep_after: '3d' })
    expect(sleepSettingsOf(NAME, '/nonexistent/docker-compose.yml')).toEqual({})
  })
})

describe('never sleeping: 0 or off', () => {
  it('accepts 0 and off for both, normalized to off', () => {
    expect(validateSleepSettings({ idle_timeout: '0', deep_sleep_after: '0' })).toEqual({ idle_timeout: 'off', deep_sleep_after: 'off' })
    expect(validateSleepSettings({ idle_timeout: 'off' })).toEqual({ idle_timeout: 'off' })
    expect(validateSleepSettings({ idle_timeout: 0, deep_sleep_after: 0 })).toEqual({ idle_timeout: 'off', deep_sleep_after: 'off' })
  })

  it('writes an idle_timeout of off as a 10-year Sablier session and reads it back as off', () => {
    const out = withSleepSettings(compose(), NAME, { idle_timeout: 'off' })
    expect(out).toContain(`${IDLE}: 87600h`)
    expect(readSleepSettings(out, NAME).idle_timeout).toBe('off')
  })

  it('normalizers', () => {
    expect(normalizeIdleTimeout('45m')).toBe('45m')
    expect(normalizeIdleTimeout('0')).toBe('off')
    expect(normalizeIdleTimeout('0m')).toBeNull()
    // Days, as hours: Sablier reads a Go duration, which has no d
    expect(normalizeIdleTimeout('1d')).toBe('24h')
    expect(normalizeIdleTimeout('7d')).toBe('168h')
    expect(normalizeIdleTimeout('0d')).toBeNull()
    expect(normalizeIdleTimeout('1.5d')).toBeNull()
    expect(normalizeDeepSleepAfter('7d')).toBe('7d')
    expect(normalizeDeepSleepAfter(0)).toBe('off')
    expect(normalizeDeepSleepAfter('10s')).toBeNull()
    expect(sessionDurationOf('off')).toBe('87600h')
    expect(sessionDurationOf('30m')).toBe('30m')
  })
})

describe('sleep limits (SANDBOX_MAX_IDLE_TIMEOUT, SANDBOX_MAX_DEEP_SLEEP_AFTER)', () => {
  const env = { SANDBOX_MAX_IDLE_TIMEOUT: '2h', SANDBOX_MAX_DEEP_SLEEP_AFTER: '1d' } as NodeJS.ProcessEnv
  it('a user: up to the limit, not above it, and not never', async () => {
    const { sleepLimitError } = await import('../../services/sleepSettings')
    expect(sleepLimitError({ idle_timeout: '2h', deep_sleep_after: '1d' }, 'user', env)).toBeNull()
    expect(sleepLimitError({ idle_timeout: '30m' }, 'user', env)).toBeNull()
    expect(sleepLimitError({ idle_timeout: '3h' }, 'user', env)).toMatch(/idle_timeout.*at most 2h on this server/)
    expect(sleepLimitError({ idle_timeout: '48h' }, 'user', env)).toMatch(/at most 2h/)
    expect(sleepLimitError({ idle_timeout: 'off' }, 'user', env)).toMatch(/never.*at most 2h/)
    expect(sleepLimitError({ deep_sleep_after: '2d' }, 'user', env)).toMatch(/deep_sleep_after.*at most 1d on this server/)
    expect(sleepLimitError({ deep_sleep_after: 'off' }, 'user', env)).toMatch(/never.*at most 1d/)
  })
  it('the admin, or no limit set: anything', async () => {
    const { sleepLimitError } = await import('../../services/sleepSettings')
    expect(sleepLimitError({ idle_timeout: 'off', deep_sleep_after: 'off' }, 'admin', env)).toBeNull()
    expect(sleepLimitError({ idle_timeout: 'off', deep_sleep_after: '30d' }, 'user', {} as NodeJS.ProcessEnv)).toBeNull()
  })
  it("a template's default above the limit is cut to it (for a user's new sandbox)", async () => {
    const { cappedSleepDefault } = await import('../../services/sleepSettings')
    expect(cappedSleepDefault('idle_timeout', '30m', 'ann@example.com', { SANDBOX_MAX_IDLE_TIMEOUT: '15m' } as NodeJS.ProcessEnv)).toBe('15m')
    expect(cappedSleepDefault('idle_timeout', '30m', 'ann@example.com', env)).toBe('30m')
    expect(cappedSleepDefault('deep_sleep_after', '7d', 'ann@example.com', env)).toBe('1d')
    expect(cappedSleepDefault('deep_sleep_after', 'off', 'ann@example.com', env)).toBe('1d')
    expect(cappedSleepDefault('deep_sleep_after', '7d', 'admin', env)).toBe('7d')
  })
})
