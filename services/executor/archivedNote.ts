import fs from 'node:fs'
import { writeFileDurable } from '../atomicWrite'
import { executorFile } from './data'

/**
 * Sandboxes that are being removed: their archive is whole and their containers are gone, so what has gone of them since
 * is in it. A delete that broke off there goes on when it is asked again. Written once no container is left, which else
 * Sablier could start, and taken back before anything can write in its volumes again (compose.ts, a restore).
 */
const file = () => executorFile('archived.json')
const notes = (): Record<string, string> => {
  try { const v: unknown = JSON.parse(fs.readFileSync(file(), 'utf8')); return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, string> : {} } catch { return {} }
}

/** Its archive's folder; null: none is noted */
export const archivedTo = (name: string): string | null => { const all = notes(); return Object.hasOwn(all, name) ? all[name] : null }

export function noteArchived(name: string, dest: string | null): void {
  const { [name]: was, ...others } = notes()
  if ((was ?? null) === dest) return
  const now = dest === null ? others : { ...others, [name]: dest }
  try {
    if (Object.keys(now).length) writeFileDurable(file(), JSON.stringify(now)); else fs.rmSync(file(), { force: true })
  } catch (err) {
    // One too many would lose data. Without one (a full disk) the delete goes on: asked again, it would archive again
    if (dest === null) throw err
    console.warn(`[archive] ${name}: that its archive is whole could not be noted:`, err instanceof Error ? err.message : err)
  }
}
