export const VOLUMES_DIR = '/var/lib/docker/volumes'
// A volume's files, as the sandbox's dockerd keeps them (its volume names: Docker's own rule)
const IN_VOLUME = /^\/var\/lib\/docker\/volumes\/([a-zA-Z0-9][a-zA-Z0-9_.-]*)\/_data(?:\/|$)/

/** The inner Docker volume a (normalized) path is in, with the folder that holds its files; null outside them. */
export function volumeOf(p: string): { name: string; root: string } | null {
  const m = IN_VOLUME.exec(p)
  return m ? { name: m[1], root: `${VOLUMES_DIR}/${m[1]}/_data` } : null
}
