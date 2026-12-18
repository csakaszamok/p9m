import fs from 'fs'
import path from 'path'
import yaml from 'js-yaml'

/** The gateway's service in a sandbox's compose file */
export const GATEWAY_SERVICE = 'egress'

/** Where Envoy's configuration is kept, in the sandbox's directory; the gateway mounts it read-only */
export const ENVOY_FILE = 'envoy.yaml'

/** Whether a compose file names the gateway; one that cannot be read or parsed: no (its own start fails on it). */
function gatewayIn(composePath: string): boolean {
  try {
    const doc = yaml.load(fs.readFileSync(composePath, 'utf8')) as { services?: Record<string, unknown> } | null
    return !!doc?.services && typeof doc.services === 'object' && GATEWAY_SERVICE in doc.services
  } catch { return false }
}

/**
 * Before a sandbox's containers are made or started: when it has a gateway, Envoy's file must be a regular file.
 * Docker makes a bind's missing source a directory, owned by root; Envoy then fails at every start, and no later write
 * of the file can rename over it. So nothing is started without the file.
 */
export function assertEnvoyFile(composePath: string): void {
  const file = path.join(path.dirname(composePath), ENVOY_FILE)
  let st: fs.Stats | null = null
  try { st = fs.lstatSync(file) } catch { /* not there */ }
  if (st?.isFile() || !gatewayIn(composePath)) return
  throw new Error(`Not started: its egress gateway's configuration ${file} is ${st ? 'not a regular file' : 'not there'}; a change of its rules writes it again`)
}

/**
 * Before Envoy's file is written: a directory at its place (Docker made it for a start without the file) is removed
 * when empty, never with what is in it. Otherwise the error names it, for removing by hand.
 */
export function clearEnvoyPlace(dir: string): void {
  const file = path.join(dir, ENVOY_FILE)
  let st: fs.Stats
  try { st = fs.lstatSync(file) } catch { return }
  if (!st.isDirectory()) return
  try { fs.rmdirSync(file) } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? String(err)
    throw new Error(`${file} is a directory, not the gateway's configuration, and it could not be removed (${code}): remove it by hand (it is not empty, or not ours to remove), then start the sandbox again`)
  }
}
