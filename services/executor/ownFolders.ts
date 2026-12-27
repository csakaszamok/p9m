import { dockerode } from '../dockerClient'
import { resolveHostSandboxesDir } from '../docker'
import { backupFolderOf } from '../dockerFilter/p9mHost'
import { ownFolderProblem, ownFoldersOf, rootsBeside, type OwnFolder } from '../dockerFilter/ownFolders'
import { modeOf } from '../dockerFilter/p9mProxy'
import { hostMountRoots, readMounts } from '../hostMounts'
import { brokenMounts, type Look } from './hostFolders'
import { selfContainerId } from '../selfContainer'

const PROJECT = 'com.docker.compose.project'

/** Purgatorium's own compose project, which its volumes are named after (dockerFilter/volumeNames.ts); undefined: not one of compose's */
export const ownStack = async (): Promise<string | undefined> =>
  (await dockerode().getContainer(selfContainerId()).inspect()).Config?.Labels?.[PROJECT]

/** The same, for the compose file of a sandbox, whose files are mounted from a volume with that name. Throws without one */
export async function stackOfFiles(): Promise<string> {
  const stack = await ownStack()
  if (!stack) throw new Error("Purgatorium's own container has no compose project, which the volume of opt/sandboxes is named after: start it with docker compose up -d")
  return stack
}

/** The host folders no sandbox gets (dockerFilter/ownFolders.ts), as Docker tells them. Throws when it does not. */
export async function ownFolders(): Promise<OwnFolder[]> {
  const docker = dockerode()
  const project = await ownStack()
  const stack = project ? await docker.listContainers({ all: true, filters: JSON.stringify({ label: [`${PROJECT}=${project}`] }) }) : []
  return ownFoldersOf(stack, await resolveHostSandboxesDir(), backupFolderOf(process.env.BACKUP_REPOSITORY), (await docker.info()).DockerRootDir)
}

/** HOST_MOUNT_ROOTS as it counts: without the folders that have to do with an own one, and those inside another one, which are given with why */
export async function mountRootsNow(folders: () => Promise<OwnFolder[]> = ownFolders): Promise<ReturnType<typeof rootsBeside>> {
  const roots = hostMountRoots()
  return roots.length ? rootsBeside(roots, await folders()) : { roots, inside: [], refused: [] }
}

/**
 * Before a sandbox's containers are taken down to be made anew from this compose file: throws when one of its host
 * folders could not be mounted again, whether docker-filter would refuse it or Docker not find it, since then the
 * sandbox could not come back; or would come back without the disks below the folder.
 */
export async function assertMountsAllowed(name: string, compose: string, deps: { folders?: () => Promise<OwnFolder[]>; stack?: () => Promise<string>; look?: Look } = {}): Promise<void> {
  const mounts = readMounts(compose)
  if (!mounts.length) return
  const own = await (deps.folders ?? ownFolders)(), enforce = modeOf(process.env.DOCKER_RULES) === 'enforce'
  if (enforce) for (const m of mounts) {
    const problem = ownFolderProblem(m.host, own)
    if (problem) throw new Error(`${name} has a host folder on ${m.target} that is no longer allowed (${problem}), so its containers cannot be made anew: unmount it on the sandbox's Resources tab`)
  }
  const [broken] = await brokenMounts(compose, { stack: await (deps.stack ?? stackOfFiles)(), roots: hostMountRoots(), own, enforce, look: deps.look })
  if (broken) throw new Error(`${name}'s containers cannot be made anew with its host folder on ${broken.mount.target}: ${broken.problem}. Put that right, or unmount it on the sandbox's Resources tab`)
}
