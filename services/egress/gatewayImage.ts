import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { EGRESS_IMAGE } from './image'

type Docker = (args: string[]) => Promise<unknown>
/** A pull that hangs must not hold up the start of Purgatorium for good */
const PULL_MS = 15 * 60_000
/** For a start somebody waits for */
export const PULL_FOR_START_MS = 2 * 60_000
const docker = (ms: number): Docker => args => promisify(execFile)('docker', args, { timeout: ms })

/** Whether it is on the host now; false too when Docker does not answer */
export const gatewayImageHere = (run: Docker = docker(10_000)): Promise<boolean> =>
  run(['image', 'inspect', '--format', '{{.Id}}', EGRESS_IMAGE]).then(() => true, () => false)

/** This release's gateway image, here on the host: pulled when it is not. Throws why it is not to be had. */
export async function ensureGatewayImage(ms = PULL_MS, run: Docker = docker(ms)): Promise<void> {
  if (await gatewayImageHere(run)) return // else the pull says why: not here, or Docker does not answer
  try { await run(['pull', '--quiet', EGRESS_IMAGE]) } catch (err) {
    const { stderr, killed, message } = err as { stderr?: string; killed?: boolean; message?: string }
    throw new Error(killed ? `its pull did not end within ${ms / 60_000} minutes` : String(stderr || message || err).trim().split('\n').pop())
  }
}
