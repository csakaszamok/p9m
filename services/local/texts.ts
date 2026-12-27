/** What the image's part says to the user (stderr). Simple English: who reads it need not know Docker */

/** Something is in the way, and the text says what and what to do: exit 2 */
export class Refused extends Error {}

const UPGRADING = 'docs/upgrading.md (https://csakaszamok.github.io/p9m/latest/upgrading/)'

export const text = {
  foreignFiles: (names: string[]) =>
    `The folder holds files that are not of this install (${names.join(', ')}): nothing was changed. Move them away, or name another parent folder with P9M_HOME.`,
  foreignEnv: `The folder holds an .env that this install did not make (setup.sh makes such a one): nothing was changed. It stays a server's install: update it by ${UPGRADING}.`,
  noInstall: 'The folder holds no install: run the install line first.',
  older: (installed: string, version: string) =>
    `${installed} is installed: ${version} is older, and there is no way back to an older version. Nothing was changed.`,
  skips: (installed: string, version: string) =>
    `${installed} is installed: updates go one minor version at a time, so not straight to ${version}. Nothing was changed: run p9m update.`,
  unreadableVersion: (value: string, version: string) =>
    `P9M_VERSION in .env is "${value}", no version, so it is not known whether ${version} may follow it. Nothing was changed: set it to the version that ran last (as ${version}), then run this again.`,
  unreadable: (key: string) =>
    `${key} in .env has a $ or a backslash that docker compose reads as something else. Write the value itself, in single quotes, then run this again.`,
  notAnAddress: (key: string, value: string) => `${key} in .env is "${value}", which is no address like http://p9m.lvh.me. Nothing was changed: correct it, then run this again.`,
  gvisorNeeded: '--gvisor: missing (yes or no for a new install)',
  gvisorOff: 'Took docker-compose.desktop.yml (p9m-gvisor) out of COMPOSE_FILE in .env',
  gvisorOn: 'Put docker-compose.desktop.yml (p9m-gvisor) into COMPOSE_FILE in .env',
  missingMinor: (installed: string, found: string) =>
    `The list of releases has nothing between ${installed} and ${found}: updates go one minor version at a time, so there is no update from here.`,
  total: (n: number) => `SANDBOX_MAX_TOTAL=${n} running sandboxes, suggested for this computer`,
  noFolder: (at: string) => `${at} cannot be read as a folder: what is in it is not on the list.`,
  noSandbox: (at: string) => `${at} is no sandbox of this install: what it names is not on the list, and stays in Docker.`,
  unreadableSandbox: (at: string) => `${at}/docker-compose.yml cannot be read: what this sandbox has is looked for in Docker by its name.`,
  notItsOwn: (name: string, what: string) => `The file of ${name} names ${JSON.stringify(what)}, which is not its own: it is not on the list, and stays.`,
  backupsThere: (folder: string) =>
    `There are backups in ${JSON.stringify(folder)}. That folder stays, unless it is inside this install's. Without BACKUP_PASSWORD, which is in .env, nobody can read them: copy it before .env is deleted.`,
  unreadableRoots: 'HOST_MOUNT_ROOTS in .env has a $ or a backslash that docker compose reads as something else: the volumes of its folders are on the list only where a sandbox names them. The end of the uninstall names those that are left. The folders themselves are not touched.',
  noReleases: (why: string) => `Could not ask for the list of releases: ${why}`,

  // p9m sbx . : why this folder does not go into a sandbox
  noDrive: (path: string) => `${path} is not a folder of this computer with a drive letter (as C:\\projects\\shop). A network folder or one of WSL cannot be opened in a sandbox: copy the project to a drive first.`,
  noWholePath: (path: string) => `${path} is not a whole path, one that begins with /.`,
  wholeDrive: (path: string) => `${path} is a whole drive: a sandbox gets one project's folder. Go into that folder and run this there.`,
  shortName: (path: string) => `${path} has a short or cut name in it (as ANNA~1, or with a dot or space after it). Open the folder by its full name and run this there.`,
  dots: (path: string) => `${path} has .. in it: give the folder's own path.`,
  badName: (path: string) => `${path}: the folder's name has a comma, a $, a backslash or a control character in it, which the list of allowed folders cannot hold. Rename the folder, or use another one.`,
  badEnd: (path: string) => `${path} ends with a space, or has an empty part in it, which the list of allowed folders cannot hold. Rename the folder, or use another one.`,
  home: (path: string) => `${path} is your home folder, with your keys and passwords in it: a sandbox gets one project's folder. Go into that folder and run this there.`,
  holdsHome: (path: string) => `${path} holds your home folder, with your keys and passwords in it: a sandbox gets one project's folder. Go into that folder and run this there.`,
  ownFolder: (path: string) => `${path} is Purgatorium's own folder or in it, with its passwords and the data of all sandboxes: no sandbox gets it.`,
  holdsOwnFolder: (path: string) => `${path} holds Purgatorium's own folder, with its passwords and the data of all sandboxes: no sandbox gets it. Go into the project's folder and run this there.`,
  keys: (path: string) => `${path} is a folder with your keys: no sandbox gets it.`,
  narrower: (names: string[], source: string) => `Took ${names.join(', ')} out of HOST_MOUNT_ROOTS in .env: ${source} holds what was named there`,
  driveName: (path: string) => `${path} is a name that Docker Desktop has for a whole drive: a sandbox gets one project's folder. Use a folder in it, or another one.`,
  notWhole: (option: string, path: string) => `--${option}: "${path}" is not the whole path of a folder as this computer writes it, so it is not known what has to do with it.`,
  dockers: (problem: string) => `${problem}, which no sandbox gets. Go into the folder of one project and run this there.`,
  notTaken: (problem: string) => `--source: the server does not take this folder, since ${problem}`,
  badSource: (source: string) => `--source: "${source}" is no folder that run.ts folder gave`,
}
