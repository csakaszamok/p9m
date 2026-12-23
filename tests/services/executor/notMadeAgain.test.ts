import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { assertMadeAgain, notMadeAgain, notMadeAgainWarnings, skipNotMadeAgain } from '../../../services/executor/notMadeAgain'
import { ROOT } from '../../helpers/importGraph'

describe('sandboxes docker-filter would not let be made again', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks() })
  it('one with the name of a service of Purgatorium, or whose addresses would take one of its own', () => {
    vi.stubEnv('HOST_DOMAIN', 'example.com'); vi.stubEnv('UI_HOST', 'console-admin.example.com')
    expect(notMadeAgain('p9m-registry-cache')).toContain("the name of one of Purgatorium's own services")
    expect(notMadeAgain('p9m-console')).toContain('console-admin.example.com')
    for (const name of ['p9m-shop', 'p9m-login', 'p9m-consol']) expect(notMadeAgain(name), name).toBeNull()
  })
  it('the warning names each with why and the two commands that move it; nothing for the others', () => {
    const w = notMadeAgainWarnings(['p9m-shop', 'p9m-internal'])
    expect(w).toHaveLength(1)
    expect(w[0]).toMatch(/^WARNING: p9m-internal .*docker compose exec p9m-executor node \/app\/scripts\/clone-sandbox\.mjs pack p9m-internal, then .*clone-sandbox\.mjs unpack <copy> <new name>/)
  })
  it('nothing takes it down that would have to make it again', () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    expect(() => assertMadeAgain('p9m-internal')).toThrow('could not be made again')
    expect(() => assertMadeAgain('p9m-shop')).not.toThrow()
    expect(skipNotMadeAgain('paths', 'p9m-internal')).toBe(true)
    expect(skipNotMadeAgain('paths', 'p9m-shop')).toBe(false)
  })
  it('the migrations that make more than the sandbox itself anew leave it alone; the executor names it at its start', () => {
    const text = (f: string) => fs.readFileSync(path.join(ROOT, 'services', f), 'utf8')
    for (const f of ['pathMigration.ts', 'appsDomainMigration.ts', 'networkMigration.ts', 'logMigration.ts']) expect(text(f), f).toMatch(/if \(skipHeld\([^)]*\) \|\| skipNotMadeAgain\(/)
    expect(text('egress/migration.ts').match(/assertMadeAgain\(name\)/g)).toHaveLength(2)
    expect(text('backup/restore.ts')).toContain('assertMadeAgain(name)')
    expect(text('executor/background.ts')).toContain('notMadeAgainWarnings(')
  })
})
