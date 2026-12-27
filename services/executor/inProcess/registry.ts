import type { Principal } from '../../principal'
import type { Handler } from '../ops'

/** One for the process: it counts the wrong passwords */
let handler: Promise<Handler<'registry.token'>> | null = null

export const registryOps = {
  'registry.token': (async (caller, args, opts) =>
    (await (handler ??= import('../registryToken').then(m => m.createRegistryToken())))(caller, args, opts)) as Handler<'registry.token'>,
  'archive.delete': (async (caller, args) => (await import('../archives')).deleteArchive(caller as Principal, args)) as Handler<'archive.delete'>,
  'names.removed': (async () => (await import('../nameOwners')).removedNames()) as Handler<'names.removed'>,
  'names.clear': (async (_caller, { raw }) => (await import('../nameOwners')).clearName(raw)) as Handler<'names.clear'>,
  'names.forget': (async (_caller, { raw }) => (await import('../nameOwners')).forgetName(raw)) as Handler<'names.forget'>,
}
