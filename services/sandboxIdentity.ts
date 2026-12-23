/**
 * Whose a sandbox is and when it was made, from its compose file's text. No package is needed for it: docker-filter
 * uses it too (otherPrefix.ts).
 */
export interface Identity { owner: string; createdAt: string }

/** The owner label of a sandbox made for the pool, for life: whose it is once it is given is in the block x-p9m */
export const NOBODY = 'p9m-pool'

/** The block, which compose leaves alone: a change of it makes no container anew. The file's own top level only */
const BLOCK = /^x-p9m:[ \t]*\r?\n(?:[ \t]+\S.*(?:\r?\n|$))*/m

/** A value as written: JSON as the create does it, or as a YAML rewrite leaves it, bare or in single quotes */
function plain(v: string | undefined): string | null {
  if (!v) return null
  if (v.startsWith('"')) {
    try { const s: unknown = JSON.parse(v); if (typeof s === 'string' && s) return s } catch { /* below */ }
  }
  if (v.length > 1 && v.startsWith("'") && v.endsWith("'")) return v.slice(1, -1).replace(/''/g, "'") || null
  return v.replace(/^["']|["']$/g, '') || null
}

/** Both as the file has them, a $ still $$; null: it does not say */
export function writtenIdentity(composeText: string): { owner: string | null; createdAt: string | null } {
  const block = BLOCK.exec(composeText)?.[0] ?? ''
  const of = (key: string) => plain(new RegExp(`^[ \\t]+${key}:[ \\t]*(.+?)\\s*$`, 'm').exec(block)?.[1])
    ?? plain(new RegExp(`^\\s*p9m\\.${key}:\\s*(.+?)\\s*$`, 'm').exec(composeText)?.[1])
  return { owner: of('owner'), createdAt: of('created_at') }
}

/** From x-p9m when it is there, else from the labels p9m.owner and p9m.created_at; admin's without either */
export function identityOf(composeText: string): Identity {
  const { owner, createdAt } = writtenIdentity(composeText)
  // The create writes a $ as $$: undone, so the owner is as in Docker's label and in a proof
  const read = (v: string) => v.replaceAll('$$', '$')
  return { owner: read(owner ?? 'admin'), createdAt: read(createdAt ?? '') }
}
