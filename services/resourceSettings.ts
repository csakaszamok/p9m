import fs from 'fs'
import { readLimits, type Limits } from './resources'
import { composePathOf } from './sleepSettings'
import yaml from 'js-yaml'

/** The sandbox's `p9m.runtime` label from its compose file; null for one without it (or unreadable). */
export function runtimeOf(name: string, composePath = composePathOf(name)): string | null {
  try {
    const doc = yaml.load(fs.readFileSync(composePath, 'utf8')) as { services?: { sandbox?: { labels?: Record<string, unknown> } } } | null
    const rt = doc?.services?.sandbox?.labels?.['p9m.runtime']
    return typeof rt === 'string' && rt ? rt : null
  } catch { return null }
}

/** The sandbox's limits from its compose file; null for one without (or unreadable). */
export function limitsOf(name: string, composePath = composePathOf(name)): Limits | null {
  try { return readLimits(fs.readFileSync(composePath, 'utf8')) } catch { return null }
}

