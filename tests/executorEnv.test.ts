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
const environmentIn = (file: string) => (yaml.load(fs.readFileSync(path.join(ROOT, file), 'utf8')) as { services: Record<string, { environment?: Record<string, string> }> }).services['p9m-executor'].environment ?? {}
// The second file is added on Docker Desktop alone: only what a Linux executor does without may be set there
const desktopEnv = environmentIn('docker-compose.desktop.yml')
const executorEnv = { ...environmentIn('docker-compose.yml'), ...('P9M_GVISOR_SERVICE' in desktopEnv && { P9M_GVISOR_SERVICE: desktopEnv.P9M_GVISOR_SERVICE }) }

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
  REGISTRY_DATA_DIR: '/registry-data',
  REGISTRY_KEY_DIR: '/run/p9m-registry-key',
  REGISTRY_CERT_DIR: '/run/p9m-registry-cert',
  RUNTIMES_DIR: '/app/runtimes',
  TEMPLATES_DIR: '/app/templates',
  HOST_CGROUP_ROOT: '/host/sys/fs/cgroup',
  P9M_PACKAGE_JSON: '/app/p9m/package.json',
  REGISTRY_CACHE_HOST: 'p9m-registry-cache',
  REGISTRY_CACHE_GHCR_HOST: 'p9m-registry-cache-ghcr',
  EGRESS_GATEWAY: 'the release gateway image',
  COMPOSE_PROJECT_NAME: "compose's own variable: set by nobody, only asked whether it is (compose.ts)",
}

/**
 * In a file the executor imports, but in a function it never calls (the module is shared with the web). Never in its
 * environment: each is the web's.
 */
const WEB_ONLY_READS: Record<string, string> = {
  OIDC_ALLOWED_DOMAINS: 'allowlist.ts: who may sign in',
  OIDC_ALLOWED_EMAILS: 'allowlist.ts: who may sign in',
  HUB_ALLOWED_DOMAINS: 'hub/config.ts: who may view the Hub',
  HUB_ALLOWED_EMAILS: 'hub/config.ts: who may view the Hub',
  HUB_TITLE: "hub/config.ts: the Hub's pages",
  LOGIN_DATA_DIR: "dataPaths.ts: the login service's own folder, which the executor never opens",
  EGRESS_SETTINGS_FILE: 'egress/settings.ts: the web works out the ranges and sets them (egress.setRanges)',
}

function readsOfExecutor(): Map<string, string[]> {
  const edges = importGraph(['services/executor/main.ts', 'services/executor/run.ts', 'services/executor/inProcess/**'], {
    // client.ts is the web's side of the socket: index.ts loads it only where the web starts
    cut: [...WEB_ONLY, 'services/executor/client.ts'],
  })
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
