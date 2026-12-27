const DAY = 86_400_000
const FOREVER = ['', '0', 'off', 'forever']

/** ARCHIVE_KEEP: after how many whole days an archive is deleted for good by itself (90d); null: never. What is not
 * understood deletes nothing. */
export function archiveKeepDays(env: NodeJS.ProcessEnv = process.env): number | null {
  const m = /^([1-9][0-9]{0,4})d$/.exec((env.ARCHIVE_KEEP ?? '').trim().toLowerCase())
  return m ? Number(m[1]) : null
}

export const archiveKeepMs = (env: NodeJS.ProcessEnv = process.env): number | null => {
  const days = archiveKeepDays(env)
  return days === null ? null : days * DAY
}

export function archiveKeepWarnings(env: NodeJS.ProcessEnv = process.env): string[] {
  if (archiveKeepDays(env) !== null || FOREVER.includes((env.ARCHIVE_KEEP ?? '').trim().toLowerCase())) return []
  return [`WARNING: ARCHIVE_KEEP: "${env.ARCHIVE_KEEP}" is not a number of days like 90d: archives are kept for ever.`]
}
