const DAY = 86_400_000
const FOREVER = ['', '0', 'off', 'forever']

/** Whole days (90d). null: for ever, and also what is not understood, which deletes nothing */
function days(value: string | undefined): number | null {
  const m = /^([1-9][0-9]{0,4})d$/.exec((value ?? '').trim().toLowerCase())
  return m ? Number(m[1]) : null
}
const inMs = (n: number | null) => n === null ? null : n * DAY
const warning = (name: string, value: string | undefined, what: string): string[] =>
  days(value) !== null || FOREVER.includes((value ?? '').trim().toLowerCase()) ? [] : [`WARNING: ${name}: "${value}" is not a number of days like 90d: ${what} are kept for ever.`]

/** ARCHIVE_KEEP: after how many whole days an archive is deleted for good by itself (90d); null: never */
export const archiveKeepDays = (env: NodeJS.ProcessEnv = process.env): number | null => days(env.ARCHIVE_KEEP)
export const archiveKeepMs = (env: NodeJS.ProcessEnv = process.env): number | null => inMs(archiveKeepDays(env))
export const archiveKeepWarnings = (env: NodeJS.ProcessEnv = process.env): string[] => warning('ARCHIVE_KEEP', env.ARCHIVE_KEEP, 'archives')

/**
 * REGISTRY_KEEP_DELETED: how long after its sandbox's removal the images in the registry are deleted; null: never.
 * docker-compose.yml has the 30d: one from before it does not hand on what .env says, and then nothing is deleted.
 */
export const imagesKeepMs = (env: NodeJS.ProcessEnv = process.env): number | null => inMs(days(env.REGISTRY_KEEP_DELETED))
export const imagesKeepWarnings = (env: NodeJS.ProcessEnv = process.env): string[] => warning('REGISTRY_KEEP_DELETED', env.REGISTRY_KEEP_DELETED, "removed sandboxes' images")
