import { memoize } from './memoize'

/**
 * The managed containers' list, shared for LIST_KEEP_MS (services/docker.ts listManagedContainers): a module of its
 * own, so the executor can forget it without loading Docker's client.
 */
export const LIST_KEEP_MS = 2000
export const keptContainerList = memoize(async () => (await import('./docker')).listManagedContainersAfresh(), { keepMs: LIST_KEEP_MS })

/** Forgets the shared list: the next one is asked of Docker. */
export function forgetContainerList(): void { keptContainerList.forget() }
