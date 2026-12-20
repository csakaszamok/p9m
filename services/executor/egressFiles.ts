import fs from 'fs'
import path from 'path'
import { readSandboxFileIfAny, writeSandboxFileAtomic } from '../sandboxFs'
import { sandboxDir } from '../sandboxPaths'
import { carefulRanges } from '../egress/decide'
import { envoyConfig } from '../egress/envoyConfig'
import { clearEnvoyPlace, ENVOY_FILE, GATEWAY_SERVICE } from '../egress/envoyFile'
import { egressNet } from '../egress/gateways'
import { policyBy, rangesStore } from '../egress/ranges'
import { checked, EGRESS_FILE, forgetState, type EgressState } from '../egress/state'
import type { ServerRanges } from './ops'

/** Throws for a state that is not one, or a sandbox that is not there. Entries whose until has passed (by now) are left out. */
export function writeState(name: string, s: EgressState, now = Date.now()): void {
  const dir = sandboxDir(name)
  if (!dir) throw new Error(`Sandbox not found: ${name}`)
  const state = checked(s)
  state.entries = state.entries.filter(e => e.until === undefined || Date.parse(e.until) > now)
  writeSandboxFileAtomic(dir, EGRESS_FILE, JSON.stringify(state, null, 2), 0o600)
  forgetState(name)
}

/**
 * Writes the sandbox's envoy.yaml from its mode, and restarts its gateway if it runs on another: when the file changed,
 * or when the gateway started before the file was last written (a restart that failed then).
 */
export async function applyMode(name: string, ranges: ServerRanges = rangesStore.get()): Promise<void> {
  const dir = sandboxDir(name)
  if (!dir) throw new Error(`Sandbox not found: ${name}`)
  const n = egressNet()
  if (n.warnings.length) throw new Error(n.warnings[0])
  const p = policyBy(name, ranges)
  // In monitor mode what decide may still refuse by its address waits for the decision (carefulRanges, beside decide)
  const text = envoyConfig({ mode: p.mode, privateOpen: p.privateOpen, careful: carefulRanges(p) }, n.purgatorium)
  const { restartIfRunning } = await import('../docker')
  const gateway = `${name}-${GATEWAY_SERVICE}`
  if (readSandboxFileIfAny(dir, ENVOY_FILE) === text) return restartIfRunning(gateway, fs.statSync(path.join(dir, ENVOY_FILE)).mtimeMs)
  // A directory Docker made at its place for a start without it: the rename cannot replace it
  clearEnvoyPlace(dir)
  // Envoy runs as a plain user: readable by all, nothing secret in it
  writeSandboxFileAtomic(dir, ENVOY_FILE, text, 0o644)
  await restartIfRunning(gateway)
}
