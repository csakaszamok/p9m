import fs from 'fs'
import os from 'os'
import path from 'path'

// Tests never write to the real data directory (/app/data: not writable on CI's Linux, the live data on a dev box)
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9m-test-data-'))
// The registry's storage: there, and nothing pushed
fs.mkdirSync(path.join(dir, 'registry-data'))
const defaults: Record<string, string> = {
  REGISTRY_KEY_DIR: path.join(dir, 'registry-key'),
  REGISTRY_CERT_DIR: path.join(dir, 'registry-cert'),
  ACCESS_TOKENS_FILE: path.join(dir, 'access-tokens.json'),
  SSH_KEYS_FILE: path.join(dir, 'ssh-keys.json'),
  REGISTRY_DATA_DIR: path.join(dir, 'registry-data'),
  REGISTRY_SCANS_FILE: path.join(dir, 'registry-scans.json'),
  REGISTRY_GC_FILE: path.join(dir, 'registry-gc.json'),
  REGISTRY_NOTIFY_SECRET_FILE: path.join(dir, 'registry-notify.secret'),
  BACKUP_REPOSITORIES_FILE: path.join(dir, 'backup-repositories.json'),
  BACKUP_UPKEEP_FILE: path.join(dir, 'backup-upkeep.json'),
  BACKUPS_DELETED_FILE: path.join(dir, 'backups-deleted.json'),
  DISK_USAGE_FILE: path.join(dir, 'disk-usage.json'),
  USER_STATS_FILE: path.join(dir, 'user-stats.json'),
  AUDIT_DIR: path.join(dir, 'audit'),
  LOGIN_DATA_DIR: path.join(dir, 'login'),
  EXECUTOR_DATA_DIR: path.join(dir, 'executor'),
  EXECUTOR_APPLIED_FILE: path.join(dir, 'executor-applied.json'),
  WAKE_TIMES_FILE: path.join(dir, 'wake-times.json'),
  // Sandbox directories: empty temp dirs unless a test points them elsewhere
  SANDBOXES_DIR: path.join(dir, 'sandboxes'),
  ARCHIVE_DIR: path.join(dir, 'archive'),
  // Rendering a page never asks GitHub for the topbar's counts (tests/services/repoInfo.test.ts turns it on)
  GITHUB_STATS: 'off',
  // One address for everyone (sbx.<HOST_DOMAIN> by default); the USER_HOST tests turn it on
  USER_HOST: 'off',
}
for (const [k, v] of Object.entries(defaults)) if (process.env[k] === undefined) process.env[k] = v

/**
 * The web's login service in the tests: a core of this process. Loaded after the test file, whose vi.mock then counts
 * for it too, and made at its first use. A file whose mocks it cannot be loaded with (half a node:fs) goes on
 * without one, with a warning.
 */
let nextRound = () => {}
beforeEach(() => nextRound())
beforeAll(async () => {
  try {
    const { setLoginForTests, newTestRound } = await import('../services/login/index')
    const { createLoginCore } = await import('../services/login/core')
    let made: ReturnType<typeof createLoginCore> | undefined
    const core = () => made ??= createLoginCore()
    setLoginForTests({ call: async (op, args) => core().call(op, args), proveNow: a => core().proveNow(a) })
    nextRound = newTestRound
    // The executor of this process takes what that core signed, as p9m-executor takes p9m-login's
    const { proofCheck, useProofs } = await import('../services/executor/proof')
    useProofs(proofCheck({ keyFile: '(the tests)', stat: () => 'one', read: () => core().publicPem }))
  } catch (err) {
    console.warn('[tests] no login service in this file, its mocks stop it from loading:', err instanceof Error ? err.message : err)
  }
})
