import type { Principal } from '../../principal'
import { ExecutorError } from '../errors'
import type { Handler } from '../ops'

/** One for the process: it counts the wrong passwords */
let handler: Promise<Handler<'registry.token'>> | null = null

export const registryOps = {
  'registry.token': (async (caller, args, opts) =>
    (await (handler ??= import('../registryToken').then(m => m.createRegistryToken())))(caller, args, opts)) as Handler<'registry.token'>,
  'registry.usage': (async (_caller, { name }) => {
    const { registryUsage } = await import('../registryUse')
    const usage = await registryUsage((await import('../../naming')).rawNameOf(name) ?? name)
    if (!usage) throw new ExecutorError(503, 'its images are still being counted')
    return usage
  }) as Handler<'registry.usage'>,
  'registry.gone': (async (_caller, { names }) => ({ gone: (await import('../registryStorage')).goneNamespaces(names) })) as Handler<'registry.gone'>,
  'archive.delete': (async (caller, args) => (await import('../archives')).deleteArchive(caller as Principal, args)) as Handler<'archive.delete'>,
  'names.removed': (async () => (await import('../imagesKeep')).removedWithDates()) as Handler<'names.removed'>,
  'names.clear': (async (_caller, { raw }) => (await import('../nameOwners')).clearName(raw)) as Handler<'names.clear'>,
  'names.forget': (async (_caller, { raw }) => (await import('../nameOwners')).forgetName(raw)) as Handler<'names.forget'>,
}
