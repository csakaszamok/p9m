import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { HELPER_IMAGE } from './helperImage'
import { helperCommand, helperUser } from './helperCommands'
import { SYSTEM_LABEL } from './dockerFilter/volumeNames'
import { selfContainerId } from './selfContainer'
import { saveOutput } from '../scripts/save-output.mjs'

const execFileAsync = promisify(execFile)

/**
 * Named volumes created by a compose project (the project name is the sandbox dir name). Without the one behind a
 * sysbox-vm sandbox's system folders (systemBase.ts): what is in it is seen through the overlays, which are listed.
 */
export async function listProjectVolumes(project: string): Promise<string[]> {
  const { stdout } = await execFileAsync('docker', ['volume', 'ls', '--format', `{{.Name}} {{.Label "${SYSTEM_LABEL}"}}`, '--filter', `label=com.docker.compose.project=${project}`])
  return stdout.split('\n').map(l => l.trim()).filter(l => l && !l.includes(' '))
}

/**
 * /p9m:teleport's secrets, as paths in docker_data: in the inner Docker's volumes folder, or beside a qemu sandbox's
 * Docker image file (its guest bind-mounts that folder over the volume). Both are always left out, whatever the runtime
 * says, so a compose file that cannot be read never lets them through
 */
export const SECRETS_IN_DOCKER_DATA = ['./claude_secrets', './volumes/claude_secrets']
/** A VM's apt cache, /var/tmp and journal: rebuilt or not needed, often large. */
export const VM_VAR_CACHES = ['./cache/apt/*', './tmp/*', './log/journal/*']

/** What an archive leaves out of a sandbox's volume (tar --exclude, relative to the volume), by its name. */
export function volumeExcludes(volume: string): string[] {
  if (volume.endsWith('_docker_data')) return SECRETS_IN_DOCKER_DATA
  // sysbox-vm's /var: a named volume (sandboxes made before the overlays) or an overlay over its base
  if (volume.endsWith('_sandbox_var') || volume.endsWith('_system_var')) return VM_VAR_CACHES
  return []
}

/**
 * Whether the volume holds a VM's disk file (p9m-docker.img): as large as the disk limit, nearly all of it holes. Only
 * such an archive is made sparse: BusyBox tar, for one, cannot unpack those, and the others stay readable by any tar
 */
export const holdsDiskFile = (runtime: string | undefined, volume: string): boolean =>
  runtime === 'qemu' && volume.endsWith('_docker_data')

// No log: Docker would write the whole archive into it as well. --init: tar as a container's first process would ignore
// the signal that ends an export early
const EXPORT_RUN = ['run', '--rm', '--init', '--log-driver', 'none']

/**
 * GNU tar, in Purgatorium's own image: surely on the host, so a delete never waits for a pull. Reading the holes of a
 * VM's disk file took minutes
 */
async function sparseExport(volume: string, exclude: string[]): Promise<string[]> {
  const { dockerode } = await import('./dockerClient')
  const self = await dockerode().getContainer(selfContainerId()).inspect()
  const { entrypoint, cmd } = helperCommand('export-sparse', exclude)
  return [...EXPORT_RUN, '--pull', 'never', '--label', 'p9m.helper=export-sparse', '--user', helperUser('export-sparse'), '--network', 'none', '-v', `${volume}:/data:ro`, '--entrypoint', ...entrypoint!, self.Image, ...cmd]
}

/** A volume as a .tar.gz, by a throwaway container; `exclude`: paths in it (./…) left out; `sparse`: see holdsDiskFile */
export async function exportVolume(volume: string, destFile: string, exclude: string[] = [], sparse = false): Promise<void> {
  const args = sparse ? await sparseExport(volume, exclude)
    : [...EXPORT_RUN, '--label', 'p9m.helper=export', '-v', `${volume}:/data:ro`, HELPER_IMAGE, ...helperCommand('export', exclude).cmd]
  try { await saveOutput(spawn('docker', args), destFile) } catch (err) {
    throw new Error(`export of volume ${volume} failed: ${err instanceof Error ? err.message : err}`)
  }
}

/** Helpers that only read a sandbox's volume. While it is deleted nobody waits for them: they are of a Purgatorium that was stopped meanwhile */
const ENDED = ['disk-usage', 'export', 'export-sparse']
const TRIES = 20

/** Docker removes none that a container names, not even one that has ended: ours are ended, or have some seconds to go */
export async function removeVolume(volume: string, pauseMs = 500): Promise<void> {
  for (let tries = 1; ; tries++) {
    try { await execFileAsync('docker', ['volume', 'rm', volume]); return } catch (err) {
      const { stderr, message } = err as { stderr?: string; message?: string }
      if (tries === TRIES || !/volume is in use/.test(`${stderr} ${message}`)) throw err
    }
    const { stdout } = await execFileAsync('docker', ['ps', '-a', '--no-trunc', '--filter', `volume=${volume}`, '--format', '{{.ID}} {{.Label "p9m.helper"}}'])
    const left = stdout.split('\n').map(l => l.trim().split(' ')).filter(([id, kind]) => id && ENDED.includes(kind)).map(([id]) => id)
    // It may go by itself in the same moment
    if (left.length) await execFileAsync('docker', ['rm', '-f', ...left]).catch(() => {})
    else await new Promise(resolve => setTimeout(resolve, pauseMs))
  }
}

async function projectContainerIds(project: string): Promise<string[]> {
  const { stdout } = await execFileAsync('docker', ['ps', '-aq', '--filter', `label=com.docker.compose.project=${project}`])
  return stdout.split('\n').map(l => l.trim()).filter(Boolean)
}

/** Stop every container of a compose project, found by label (works without a compose file). */
export async function stopProjectContainers(project: string): Promise<void> {
  const ids = await projectContainerIds(project)
  if (ids.length) await execFileAsync('docker', ['stop', ...ids])
}

/** Remove every container of a compose project, including ones compose no longer knows about. */
export async function removeProjectContainers(project: string): Promise<void> {
  const ids = await projectContainerIds(project)
  if (ids.length) await execFileAsync('docker', ['rm', '-f', ...ids])
}

/**
 * Workaround for Traefik (v3.6) + traefik.docker.allownonrunning: removing an
 * already-stopped container emits only a "destroy" event, which Traefik does not
 * act on, so the removed sandbox's router lingers (404) until some other container
 * event. A throwaway container emits start/die and makes Traefik re-read.
 */
export async function nudgeTraefik(): Promise<void> {
  await execFileAsync('docker', ['run', '--rm', '--label', 'p9m.helper=nudge', '--network', 'none', HELPER_IMAGE, ...helperCommand('nudge').cmd])
}
