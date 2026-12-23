/**
 * Whose a sandbox is and when it was made, from its compose file's text. No package is needed for it: docker-filter
 * uses it too (otherPrefix.ts).
 */
export interface Identity { owner: string; createdAt: string }

/** The owner label of a sandbox made for the pool, for life: whose it is once it is given is in the block x-p9m */
export const NOBODY = 'p9m-pool'

/** Written into the labels by the create, and read here only */
const OWNER = 'p9m.owner', CREATED_AT = 'p9m.created_at'
/** For Docker's lists: containers made for the pool, of given sandboxes too */
export const MADE_FOR_NOBODY = `${OWNER}=${NOBODY}`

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
  const of = (key: string, label: string) => plain(new RegExp(`^[ \\t]+${key}:[ \\t]*(.+?)\\s*$`, 'm').exec(block)?.[1])
    ?? plain(new RegExp(`^\\s*${label.replace('.', '\\.')}:\\s*(.+?)\\s*$`, 'm').exec(composeText)?.[1])
  return { owner: of('owner', OWNER), createdAt: of('created_at', CREATED_AT) }
}

/** From x-p9m when it is there, else from the labels p9m.owner and p9m.created_at; admin's without either */
export function identityOf(composeText: string): Identity {
  const { owner, createdAt } = writtenIdentity(composeText)
  // The create writes a $ as $$: undone, so the owner is as in Docker's label and in a proof
  const read = (v: string) => v.replaceAll('$$', '$')
  return { owner: read(owner ?? 'admin'), createdAt: read(createdAt ?? '') }
}

/** From a container's labels, as Docker has them: only for one without a folder, or whose file does not say */
export const identityOfLabels = (labels: Record<string, string> | undefined): Identity =>
  ({ owner: labels?.[OWNER] ?? 'admin', createdAt: labels?.[CREATED_AT] ?? '' })

/** The text with the block x-p9m: { owner, created_at }, in the place of the one there; every other line as it was */
export function withIdentity(composeText: string, id: Identity): string {
  const nl = /\r?\n/.exec(composeText)?.[0] ?? '\n'
  // As the create writes the label: compose reads $$ as $, and looks for no variable
  const written = (v: string) => JSON.stringify(v).replaceAll('$', () => '$$')
  const block = `x-p9m:${nl}  owner: ${written(id.owner)}${nl}  created_at: ${written(id.createdAt)}${nl}`
  return BLOCK.test(composeText) ? composeText.replace(BLOCK, () => block) : block + composeText
}
