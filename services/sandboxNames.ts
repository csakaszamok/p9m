import crypto from 'node:crypto'
import { allGrants, nameTakenByGrant } from './appNames'
import type { SandboxMeta } from './executor/types'
import { rawNameOf } from './naming'
import { allSandboxDirs } from './sandboxPaths'
import { ownHostTaken } from './uiHost'

/**
 * Names for new sandboxes nobody named: six lower-case letters and digits, a letter first (k3x9q2). Lower case
 * because the name starts every app address (k3x9q2-web.<domain>) and DNS ignores case; about 1.5 billion of them,
 * so thousands of sandboxes almost never draw a taken one, and a taken one is drawn again.
 */

const LETTERS = 'abcdefghijklmnopqrstuvwxyz'
const CHARS = `${LETTERS}0123456789`
export const GENERATED_NAME = /^[a-z][a-z0-9]{5}$/

/** One name; randomInt is crypto's (unbiased), given in tests. */
export function randomSandboxName(randomInt: (max: number) => number = crypto.randomInt): string {
  let name = LETTERS[randomInt(LETTERS.length)]
  for (let i = 1; i < 6; i++) name += CHARS[randomInt(CHARS.length)]
  return name
}

/** A name isFree accepts, or null when 64 draws found none. */
export function generateSandboxName(isFree: (name: string) => boolean, randomInt?: (max: number) => number): string | null {
  for (let i = 0; i < 64; i++) { const n = randomSandboxName(randomInt); if (isFree(n)) return n }
  return null
}

/**
 * Raw (unprefixed) names of every sandbox that currently exists, live or
 * deep-sleeping, those of the pool too (URLs are built from the raw name), so createSandbox can check
 * a new raw name against them.
 */
export function existingRawNames(containers: SandboxMeta[]): Set<string> {
  const names = new Set<string>()
  const add = (n: string) => { const raw = rawNameOf(n); if (raw) names.add(raw) }
  for (const c of containers) add(c.name)
  for (const e of allSandboxDirs()) add(e.name)
  return names
}

/**
 * Traefik's sandbox router is HostRegexp(`^${raw_name}-[a-z0-9-]+[.]domain$`),
 * and Traefik prefers the longer/more specific rule. So if raw name R is a
 * strict prefix of an existing raw name E (or vice versa) followed by '-',
 * one sandbox's router would also match the other's hosts and hijack its
 * traffic. Returns the conflicting existing raw name, or null if none.
 */
export function conflictingRawName(rawName: string, existingNames: Set<string>): string | null {
  for (const e of existingNames) {
    if (e === rawName) continue
    if (rawName.startsWith(`${e}-`) || e.startsWith(`${rawName}-`)) return e
  }
  return null
}

/**
 * A free name for a new sandbox nobody named: no sandbox has it or conflicts with it, and it would not take one of
 * Purgatorium's own addresses. Null when none was found. From the sandbox directories only (a directory listing), unless
 * more is given: asking Docker about every container took 10-20 s on a busy server; the create checks the containers
 * again, and one without a name draws another on a clash.
 */
export function freeRawName(taken: Set<string> = existingRawNames([])): string | null {
  const grants = allGrants().map(g => g.grant)
  return generateSandboxName(raw => !taken.has(raw) && !conflictingRawName(raw, taken) && !ownHostTaken(raw) && !nameTakenByGrant(raw, grants))
}
