import { dockerode } from '../dockerClient'
import { resolveHostSandboxesDir } from '../docker'
import { backupFolderOf } from '../dockerFilter/p9mHost'
import { ownFolderProblem, ownFoldersOf, type OwnFolder } from '../dockerFilter/ownFolders'
import { modeOf } from '../dockerFilter/p9mProxy'
import { readMounts } from '../hostMounts'
import { selfContainerId } from '../selfContainer'

const PROJECT = 'com.docker.compose.project'

/** The host folders no sandbox gets (dockerFilter/ownFolders.ts), as Docker tells them. Throws when it does not. */
export async function ownFolders(): Promise<OwnFolder[]> {
  const docker = dockerode()
  const project = (await docker.getContainer(selfContainerId()).inspect()).Config?.Labels?.[PROJECT]
  const stack = project ? await docker.listContainers({ all: true, filters: JSON.stringify({ label: [`${PROJECT}=${project}`] }) }) : []
  return ownFoldersOf(stack, await resolveHostSandboxesDir(), backupFolderOf(process.env.BACKUP_REPOSITORY), (await docker.info()).DockerRootDir)
}

/**
 * Before a sandbox's containers are taken down to be made anew from this compose file: throws when docker-filter would
 * refuse them for a host folder with Purgatorium's own files, since then the sandbox could not come back.
 */
export async function assertMountsAllowed(name: string, compose: string, folders: () => Promise<OwnFolder[]> = ownFolders): Promise<void> {
  const mounts = readMounts(compose)
  if (!mounts.length || modeOf(process.env.DOCKER_RULES) !== 'enforce') return
  const own = await folders()
  for (const m of mounts) {
    const problem = ownFolderProblem(m.host, own)
    if (problem) throw new Error(`${name} has a host folder on ${m.target} that is no longer allowed (${problem}), so its containers cannot be made anew: unmount it on the sandbox's Resources tab`)
  }
}
