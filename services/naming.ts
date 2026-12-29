/**
 * Purgatorium's technical short name is p9m: sandboxes are `p9m-<raw>` with `p9m.*` labels.
 */
const LABEL_NS = 'p9m'

/** Empty is not set, as compose passes it on */
export function sandboxPrefix(): string {
  return process.env.SANDBOX_PREFIX || 'p9m'
}

export function sandboxName(raw: string): string {
  return `${sandboxPrefix()}-${raw}`
}

/** A raw name a new sandbox may have. */
export const RAW_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/

/** A repository's name as the registry takes it (at most 255 characters); no `..` and no empty part, which a URL would resolve to another's */
export const REPO_NAME = /^(?!.*(?:\.\.|\/\/))[a-z0-9]+(?:[._/-]+[a-z0-9]+)*$/
export const REPO_MAX = 255
/** Repositories in one ask for a token (registry.token) */
export const REPOS_MAX = 20
/** Namespaces in one question whether anything is in them (registry.gone) */
export const NAMES_MAX = 500
/** A sandbox's registry password, as long as it may be typed */
export const PASSWORD_MAX = 200

/** The raw name (what URLs are built from) of a sandbox name, or null if it has no known prefix. */
export function rawNameOf(name: string): string | null {
  const p = sandboxPrefix()
  return name.startsWith(`${p}-`) && name.length > p.length + 1 ? name.slice(p.length + 1) : null
}

export function labelKey(key: string): string {
  return `${LABEL_NS}.${key}`
}

export function readLabel(labels: Record<string, string> | undefined, key: string): string | undefined {
  return labels?.[`${LABEL_NS}.${key}`]
}

/** Docker label filters for managed sandbox containers (one query each: Docker ANDs label filters). */
export function managedLabelFilters(): string[] {
  return [`${LABEL_NS}.managed=true`]
}
