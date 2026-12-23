import type { Handler } from '../ops'

/** What is asked of a sandbox's own Docker */

const apps: Handler<'inner.apps'> = async (_caller, { name }) => (await import('../inner/apps')).appsOf(name)

export const innerOps = { 'inner.apps': apps }
