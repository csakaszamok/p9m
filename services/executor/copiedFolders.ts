import path from 'node:path'
import { backupState } from '../backup/state'
import { gatewayIpIn } from '../egress/compose'
import { sandboxPrefix } from '../naming'
import { readSandboxFileIfAny } from '../sandboxFs'
import { listSandboxDirs, type SandboxDirEntry } from '../sandboxPaths'

const orNull = <T>(f: () => T): T | null => { try { return f() } catch { return null } }
const given = (e: SandboxDirEntry) => readSandboxFileIfAny(e.dir, 'instance-name')?.trim() || null
const gateway = (e: SandboxDirEntry) => orNull(() => gatewayIpIn(readSandboxFileIfAny(e.dir, 'docker-compose.yml') ?? ''))
const backups = (e: SandboxDirEntry) => orNull(() => backupState(e.name)?.backupId ?? null)
const shown = (e: SandboxDirEntry) => `opt/sandboxes/${path.basename(path.dirname(e.dir))}/${e.name}`

/**
 * Folders of opt/sandboxes copied by hand from another sandbox's: they still have the name it was given at its create,
 * and its gateway address or its backups. Two sandboxes Purgatorium made never share these: a clone or a restore gets a
 * name and an address of its own. check-host.sh says the same.
 */
export function copiedFolderWarnings(dirs: SandboxDirEntry[] = listSandboxDirs()): string[] {
  return dirs.flatMap(copy => {
    const name = given(copy)
    const of = name && dirs.find(e => e.name === `${sandboxPrefix()}-${name}`)
    if (!of || of === copy) return []
    const ip = gateway(copy), id = backups(copy)
    const traffic = ip !== null && ip === gateway(of)
    if (!traffic && (id === null || id !== backups(of))) return []
    return [`WARNING: ${shown(copy)} is a copy of ${shown(of)}, made by hand. As long as it is there, ${traffic ? `all outgoing traffic of ${of.name} is refused, and ` : ''}the short app names of ${of.name} do not work. Move ${shown(copy)} out of opt/sandboxes`]
  })
}
