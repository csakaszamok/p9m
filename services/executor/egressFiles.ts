import fs from 'fs'
import path from 'path'
import { readSandboxFileIfAny, writeSandboxFileAtomic } from '../sandboxFs'
import { sandboxDir } from '../sandboxPaths'
import { WEB_READS } from '../webUser'
import { carefulRanges, type Policy } from '../egress/decide'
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
  writeSandboxFileAtomic(dir, EGRESS_FILE, JSON.stringify(state, null, 2), WEB_READS)
  forgetState(name)
}

/** The gateway's Envoy file by these rules */
export function envoyText(p: Policy): string {
  const n = egressNet()
  if (n.warnings.length) throw new Error(n.warnings[0])
  // In monitor mode what decide may still refuse by its address waits for the decision (carefulRanges, beside decide)
  return envoyConfig({ mode: p.mode, privateOpen: p.privateOpen, careful: carefulRanges(p) }, n.purgatorium, n.keys)
}

/** Beside envoy.yaml while its gateway may not have it yet: written before the file, gone once the gateway is told */
export const ENVOY_PENDING = 'envoy.yaml.pending'

/**
 * Writes the sandbox's envoy.yaml from its mode, and restarts its gateway if it runs on another: when the file changed,
 * or when an earlier restart did not finish (ENVOY_PENDING is there, also after Purgatorium was restarted). A gateway
 * that does not run takes the file at its start.
 */
export async function applyMode(name: string, ranges: ServerRanges = rangesStore.get()): Promise<void> {
  const dir = sandboxDir(name)
  if (!dir) throw new Error(`Sandbox not found: ${name}`)
  const text = envoyText(policyBy(name, ranges))
  const pending = path.join(dir, ENVOY_PENDING)
  if (readSandboxFileIfAny(dir, ENVOY_FILE) !== text) {
    // First the mark: a Purgatorium stopped between the two still knows the gateway has not got it
    writeSandboxFileAtomic(dir, ENVOY_PENDING, '', 0o644)
    // A directory Docker made at its place for a start without it: the rename cannot replace it
    clearEnvoyPlace(dir)
    // Envoy runs as a plain user: readable by all, nothing secret in it
    writeSandboxFileAtomic(dir, ENVOY_FILE, text, 0o644)
  } else if (!fs.existsSync(pending)) return
  await (await import('../docker')).restartIfRunning(`${name}-${GATEWAY_SERVICE}`)
  fs.rmSync(pending, { force: true })
}
