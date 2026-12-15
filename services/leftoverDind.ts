import fs from 'fs'
import yaml from 'js-yaml'
import { entriesIn } from './sandboxPaths'
import { isDindSandbox } from './networkMigration'

export { isDindSandbox }

/**
 * Sandboxes made with the removed dind runtime, read from their compose files (so a deep-sleeping one, which has no
 * container, and one from before the p9m.runtime label are found too). They keep running from that file, privileged.
 */
export function leftoverDindSandboxes(flatDir?: string): string[] {
  const names: string[] = []
  for (const { name, dir } of entriesIn(flatDir)) {
    try {
      const doc = yaml.load(fs.readFileSync(`${dir}/docker-compose.yml`, 'utf8')) as { services?: { sandbox?: { image?: unknown; labels?: unknown } } } | null
      if (isDindSandbox(doc?.services?.sandbox)) names.push(name)
    } catch { /* no compose file, or not YAML: not ours to judge */ }
  }
  return names.sort()
}
