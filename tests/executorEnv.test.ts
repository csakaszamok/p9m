import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import yaml from 'js-yaml'
import { importGraph, ROOT } from './helpers/importGraph'
import { WEB_ONLY } from '../services/executor/boundary'

/**
 * The p9m-executor service lists its environment explicitly: a variable its code reads that is not listed never
 * reaches it, and it would go by the default without anyone noticing.
 */
const compose = yaml.load(fs.readFileSync(path.join(ROOT, 'docker-compose.yml'), 'utf8')) as { services: Record<string, { environment?: Record<string, string> }> }
const executorEnv = compose.services['p9m-executor'].environment ?? {}

/** Read, never set in the compose file: their default is right in the container (each with it) */
const INTERNAL_ENV: Record<string, string> = {
  SANDBOXES_DIR: '/opt/sandboxes',
  ARCHIVE_DIR: '/opt/archive',
  EXECUTOR_DATA_DIR: '/app/data/executor',
  LEGACY_DATA_DIR: 'given to the one-shot p9m-executor-data, not to the executor (services/executor/data.ts)',
  EXECUTOR_SOCKET: '/run/p9m-executor/executor.sock',
  BACKUPS_DELETED_FILE: 'data/executor/backups-deleted.json',
  BACKUP_REPOSITORIES_FILE: 'data/executor/backup-repositories.json',
  BACKUP_UPKEEP_FILE: 'data/executor/backup-upkeep.json',
  DISK_USAGE_FILE: 'data/executor/disk-usage.json',
  REGISTRY_GC_FILE: 'data/executor/registry-gc.json',
  RUNTIMES_DIR: '/app/runtimes',
  TEMPLATES_DIR: '/app/templates',
  HOST_CGROUP_ROOT: '/host/sys/fs/cgroup',
  P9M_PACKAGE_JSON: '/app/p9m/package.json',
  FILES_MAX_UPLOAD: '100 MB',
  SANDBOX_PREFIX: 'p9m',
  SANDBOX_QUOTA_MAX: 'none',
  REGISTRY_CACHE_HOST: 'p9m-registry-cache',
  REGISTRY_CACHE_GHCR_HOST: 'p9m-registry-cache-ghcr',
  EGRESS_GATEWAY: 'the release gateway image',
}

/**
 * In a file the executor imports, but in a function it never calls (the module is shared with the web). Never in its
 * environment: each is the web's.
 */
const WEB_ONLY_READS: Record<string, string> = {
  OIDC_ISSUER: 'allowlist.ts: who may sign in',
  OIDC_CLIENT_ID: 'allowlist.ts: who may sign in',
  OIDC_CLIENT_SECRET: 'allowlist.ts: whether OIDC is on, for signing in',
  OIDC_ALLOWED_DOMAINS: 'allowlist.ts: who may sign in',
  OIDC_ALLOWED_EMAILS: 'allowlist.ts: who may sign in',
  HUB_ALLOWED_DOMAINS: 'hub/config.ts: who may view the Hub',
  HUB_ALLOWED_EMAILS: 'hub/config.ts: who may view the Hub',
  HUB_TITLE: "hub/config.ts: the Hub's pages",
  LOGIN_DATA_DIR: "dataPaths.ts: the login service's own folder, which the executor never opens",
  SSH_KEYS_FILE: 'sshKeys.ts: the keys file the web keeps; the executor gets keys in calls',
  EGRESS_SETTINGS_FILE: 'egress/settings.ts: the web works out the ranges and sets them (egress.setRanges)',
  REGISTRY_AUTH_DIR: "registryAuth.ts: the registry's keys; the executor uses only hashPassword",
  WEB_USER: "webUser.ts: who the web runs as; the executor gives its files to the web's group either way",
}

function readsOfExecutor(): Map<string, string[]> {
  const edges = importGraph(['services/executor/main.ts', 'services/executor/run.ts', 'services/executor/inProcess/**'], { cut: WEB_ONLY })
  const files = new Set<string>()
  for (const e of edges) { files.add(e.from); if (e.to && !e.to.startsWith('pkg:')) files.add(e.to) }
  const reads = new Map<string, string[]>()
  for (const f of files) {
    const text = fs.readFileSync(path.join(ROOT, f), 'utf8')
    for (const m of text.matchAll(/\b(?:process\.env|env)\.([A-Z][A-Z0-9_]+)/g)) reads.set(m[1], [...new Set([...(reads.get(m[1]) ?? []), f])])
  }
  return reads
}

describe("the executor's environment", { timeout: 60_000 }, () => {
  const reads = readsOfExecutor()

  it('every variable executor code reads is in its compose environment', () => {
    const missing = [...reads].filter(([k]) => !(k in executorEnv) && !(k in INTERNAL_ENV) && !(k in WEB_ONLY_READS)).map(([k, f]) => `${k} (${f.join(', ')})`)
    expect(missing).toEqual([])
  })

  it("the web's own never are, and the lists name only what is read", () => {
    expect(Object.keys(WEB_ONLY_READS).filter(k => k in executorEnv)).toEqual([])
    expect([...Object.keys(INTERNAL_ENV), ...Object.keys(WEB_ONLY_READS)].filter(k => !reads.has(k))).toEqual([])
  })
})
