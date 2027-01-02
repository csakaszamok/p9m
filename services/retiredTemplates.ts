import { listTemplates, type SandboxTemplate } from './templateLoader'
import { BUILTIN_DEFAULT_TEMPLATE } from './defaultTemplate'

export interface RetiredTemplate {
  /** The template to take in its place */
  instead: string
  /** What to do beside that, for the same as before */
  how?: string
  /** As in its template.yaml: the processors the images in its sandboxes' data are made for */
  arch?: string[]
}

/**
 * The templates Purgatorium had once and has no more, each with what takes its place. Only here: whoever removes a
 * template writes its name in, and its sandboxes' backups and copies stay good.
 */
export const RETIRED_TEMPLATES: Record<string, RetiredTemplate> = {
  'dind-standard': { instead: 'empty' },
  'sysbox-sandbox': { instead: 'empty' },
  'portainer': { instead: 'empty', how: 'then start docs/examples/portainer in it' },
  'tcp-demo': { instead: 'empty', how: 'then start docs/examples/tcp-demo in it' },
  'claude-code-minimal': { instead: 'claude-code' },
  'claude-code-ecc': { instead: 'claude-code', arch: ['amd64'] },
}

const has = (name: string) => listTemplates().some(t => t.name === name)

/** undefined for a name that was never one, and for one that is there (again: an administrator may put it back) */
export function retiredTemplate(name: string): RetiredTemplate | undefined {
  return Object.hasOwn(RETIRED_TEMPLATES, name) && !has(name) ? RETIRED_TEMPLATES[name] : undefined
}

/**
 * The template of a sandbox made without a starter stack, for the data of one made from `name` (a copy, a restore): a
 * retired one counts as the empty one, as the stack comes with the data. undefined: this server cannot make it.
 */
export function templateForData(name: string): string | undefined {
  const made = retiredTemplate(name) ? BUILTIN_DEFAULT_TEMPLATE : name
  return has(made) ? made : undefined
}

/** What a sandbox's processors are checked against (templateArch.ts): the images in a retired one's data are still its */
export const archOfData = (name: string, t: Pick<SandboxTemplate, 'name' | 'arch'>): Pick<SandboxTemplate, 'name' | 'arch'> => {
  const retired = retiredTemplate(name)
  return retired ? { name, arch: retired.arch } : t
}

/** For who asks for a new sandbox from it; undefined: it is not a retired one */
export function retiredRefusal(name: string): string | undefined {
  const r = retiredTemplate(name)
  return r && `the template ${name} was removed: take ${r.instead} instead${r.how ? `, ${r.how}` : ''} (GET /templates lists them all)`
}

/** For a create that names none, and for the log at start */
export function retiredDefault(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const name = env.DEFAULT_TEMPLATE
  const r = name ? retiredTemplate(name) : undefined
  return r && `DEFAULT_TEMPLATE in .env names ${name}, a template that was removed: the administrator has to set it to ${r.instead}${r.instead === BUILTIN_DEFAULT_TEMPLATE ? '' : ` (or to ${BUILTIN_DEFAULT_TEMPLATE}, for no starter stack)`}, then run docker compose up -d`
}

/** For who restores a sandbox made from one: what differs. null: nothing */
export const retiredNote = (name: string): string | null =>
  retiredTemplate(name) ? `The template it was made from (${name}) was removed since: it shows ${BUILTIN_DEFAULT_TEMPLATE}, and its apps and data are those of the backup` : null
