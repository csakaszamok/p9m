import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { HELPER_IMAGE } from './helperImage'
import { helperCommand } from './helperCommands'

const run = promisify(execFile)

/** A gVisor release: its date and its number of that day */
export type GvisorVersion = [date: number, patch: number]

/** The gVisor release the runtime design was validated against. */
export const MIN_GVISOR: GvisorVersion = [20261224, 0]

export const gvisorNewEnough = (v: GvisorVersion) => (v[0] - MIN_GVISOR[0] || v[1] - MIN_GVISOR[1]) >= 0

/** As runsc and its downloads write it */
export const gvisorText = (v: GvisorVersion) => `release-${v[0]}.${v[1]}`

/** The release in `runsc --version`; null when there is none. */
export function parseGvisorVersion(output: string): GvisorVersion | null {
  const m = /release-(\d{8})\.(\d+)/.exec(output)
  return m ? [Number(m[1]), Number(m[2])] : null
}

let known: GvisorVersion | null = null

/** Tests: ask the host again. */
export function _resetGvisorVersion(): void { known = null }

/**
 * The host's gVisor version, null when it cannot be told (no gVisor, no Docker access). Docker's API does not say it,
 * so the runsc Docker's runtime list names runs in a throw-away container. Only a version new enough is kept: after an
 * upgrade of gVisor an old one must not linger.
 */
export async function gvisorVersion(): Promise<GvisorVersion | null> {
  if (known) return known
  try {
    const { stdout: info } = await run('docker', ['info', '--format', '{{json .Runtimes}}'], { timeout: 30_000 })
    const binary = (JSON.parse(info) as Record<string, { path?: string } | undefined>).gvisor?.path
    if (!binary) return null
    // --mount, not -v: a runsc that is not there fails the run instead of leaving an empty folder in its place on the host
    const { entrypoint, cmd } = helperCommand('gvisor-version')
    const { stdout } = await run('docker', ['run', '--rm', '--label', 'p9m.helper=gvisor-version', '--network', 'none', '--mount', `type=bind,src=${binary},dst=/runsc,readonly`, '--entrypoint', ...entrypoint!, HELPER_IMAGE, ...cmd], { timeout: 120_000 })
    const version = parseGvisorVersion(stdout)
    if (version && gvisorNewEnough(version)) known = version
    return version
  } catch {
    return null
  }
}
