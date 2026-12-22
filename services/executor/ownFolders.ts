import { dockerode } from '../dockerClient'
import { resolveHostSandboxesDir } from '../docker'
import { backupFolderOf } from '../dockerFilter/p9mHost'
import { ownFoldersOf, type OwnFolder } from '../dockerFilter/ownFolders'
import { selfContainerId } from '../selfContainer'

const PROJECT = 'com.docker.compose.project'

/** The host folders no sandbox gets (dockerFilter/ownFolders.ts), as Docker tells them. Throws when it does not. */
export async function ownFolders(): Promise<OwnFolder[]> {
  const docker = dockerode()
  const project = (await docker.getContainer(selfContainerId()).inspect()).Config?.Labels?.[PROJECT]
  const stack = project ? await docker.listContainers({ all: true, filters: JSON.stringify({ label: [`${PROJECT}=${project}`] }) }) : []
  return ownFoldersOf(stack, await resolveHostSandboxesDir(), backupFolderOf(process.env.BACKUP_REPOSITORY))
}
