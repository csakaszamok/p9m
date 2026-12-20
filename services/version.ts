import fs from 'fs'

export const REPO = 'csakaszamok/p9m'

let version: string | null | undefined

function readVersion(): string | null {
  // The image's /app/package.json is its base's: Purgatorium's own is copied next to it
  try { return (JSON.parse(fs.readFileSync(process.env.P9M_PACKAGE_JSON ?? '/app/p9m/package.json', 'utf8')) as { version?: string }).version ?? null } catch { return null }
}

/** Purgatorium's own version (its package.json), null if unknown. */
export function p9mVersion(): string | null {
  if (version === undefined) version = readVersion()
  return version
}

export function _resetVersion(): void { version = undefined }
