import fs from 'fs'
import { parseDuration } from '../duration'
import { resticEnvRefused } from '../helperCommands'

export interface BackupConfig {
  repository: string
  password: string
  minIntervalMs: number
  keep: number
  keepDeletedMs: number
  maxStopMs: number
  /** The storage's credentials (storage.env): they go to restic's container as environment, nowhere else. */
  env: Record<string, string>
}

const STORAGE_ENV = '/app/backup/storage.env'
const DEFAULTS = { BACKUP_MIN_INTERVAL: '24h', BACKUP_KEEP: '7', BACKUP_KEEP_DELETED: '30d', BACKUP_MAX_STOP: '30m' }

function readText(p: string): string | null {
  try { return fs.readFileSync(p, 'utf8') } catch { return null }
}

/** KEY=value lines; blank lines, # comments and lines without = are skipped; one pair of quotes around a value is removed. */
function parseEnvFile(text: string | null): Record<string, string> {
  const env: Record<string, string> = {}
  for (const line of (text ?? '').split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(line)
    if (!m) continue
    env[m[1]] = m[2].trim().replace(/^(["'])(.*)\1$/, '$2')
  }
  return env
}

function duration(env: NodeJS.ProcessEnv, name: keyof typeof DEFAULTS): number | null {
  return parseDuration(env[name] || DEFAULTS[name])
}

function keepOf(env: NodeJS.ProcessEnv): number | null {
  const v = env.BACKUP_KEEP || DEFAULTS.BACKUP_KEEP
  return /^[1-9][0-9]{0,5}$/.test(v) ? Number(v) : null
}

/** The backup settings; null when backups are off (no repository, or no password). */
export function backupConfig(env: NodeJS.ProcessEnv = process.env, readFile: (p: string) => string | null = readText): BackupConfig | null {
  if (!env.BACKUP_REPOSITORY || !env.BACKUP_PASSWORD) return null
  return {
    repository: env.BACKUP_REPOSITORY,
    password: env.BACKUP_PASSWORD,
    minIntervalMs: duration(env, 'BACKUP_MIN_INTERVAL') ?? parseDuration(DEFAULTS.BACKUP_MIN_INTERVAL)!,
    keep: keepOf(env) ?? Number(DEFAULTS.BACKUP_KEEP),
    keepDeletedMs: duration(env, 'BACKUP_KEEP_DELETED') ?? parseDuration(DEFAULTS.BACKUP_KEEP_DELETED)!,
    maxStopMs: duration(env, 'BACKUP_MAX_STOP') ?? parseDuration(DEFAULTS.BACKUP_MAX_STOP)!,
    env: parseEnvFile(readFile(STORAGE_ENV)),
  }
}

const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** A message as a sandbox's owner may read it: where the storage is (an address, a bucket) is the admin's to know. */
export function hideRepository(text: string, { repository }: Pick<BackupConfig, 'repository'>): string {
  // s3:https://host/bucket, sftp:user@host:/folder, or a folder on this host
  const place = repository.replace(/^\w+:(?!\/\/)/, '').replace(/^\w+:\/\//, '').replace(/^[^/@]*@/, '')
  const host = /^[^/:]*/.exec(place)![0]
  const folder = place.slice(host.length).replace(/^:(\d+(?=\/|$))?/, '')
  const said = [
    ...[repository, folder].filter(s => s.length > 2).map(literal),
    '\\w+://[^\\s"\']+',
    ...(host.length > 2 ? [`(?:[^\\s"'@]+@)?[\\w.-]*(?<!\\w)${literal(host)}(?!\\w)`] : []),
    '\\b\\d{1,3}(?:\\.\\d{1,3}){3}\\b(?::\\d+)?',
    '\\[[0-9a-f:]+\\](?::\\d+)?',
  ]
  return text.replace(new RegExp(said.join('|'), 'gi'), '…')
}

/** Warnings about the backup settings. They name the variables, never their values. */
export function backupWarnings(env: NodeJS.ProcessEnv = process.env, readFile: (p: string) => string | null = readText): string[] {
  if (!env.BACKUP_REPOSITORY) return []
  if (!env.BACKUP_PASSWORD) return ['WARNING: BACKUP_REPOSITORY is set but BACKUP_PASSWORD is not: backups stay off. Set BACKUP_PASSWORD (and keep it somewhere other than this server).']
  const warnings: string[] = []
  for (const name of ['BACKUP_MIN_INTERVAL', 'BACKUP_KEEP_DELETED', 'BACKUP_MAX_STOP'] as const) {
    if (duration(env, name) === null) warnings.push(`WARNING: ${name} is not a duration like 30m, 24h or 7d: the default ${DEFAULTS[name]} is used.`)
  }
  if (keepOf(env) === null) warnings.push(`WARNING: BACKUP_KEEP is not a whole number above 0: the default ${DEFAULTS.BACKUP_KEEP} is used.`)
  const refused = Object.keys(parseEnvFile(readFile(STORAGE_ENV))).filter(resticEnvRefused)
  if (refused.length) warnings.push(`WARNING: backup/storage.env sets ${refused.join(', ')}, which could name a program to run: docker-filter refuses the backups while DOCKER_RULES is enforce (the default). Remove it.`)
  return warnings
}
