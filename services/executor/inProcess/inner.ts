import type { Handler } from '../ops'

/** What is asked of a sandbox's own Docker */

const apps: Handler<'inner.apps'> = async (_caller, { name }) => (await import('../inner/apps')).appsOf(name)

const containers: Handler<'inner.containers'> = async (_caller, { name }) => (await import('../inner/lists')).containersOf(name)

const volumes: Handler<'inner.volumes'> = async (_caller, { name }) => (await import('../inner/lists')).volumesOf(name)

export const innerOps = { 'inner.apps': apps, 'inner.containers': containers, 'inner.volumes': volumes }
