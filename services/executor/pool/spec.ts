import { hostResources } from '../../docker'
import { clampToHost, resourceDefaults, type Limits } from '../../resources'
import { NOBODY } from '../../sandboxIdentity'
import { writtenSleep } from '../../sleepSettings'
import { loadTemplate } from '../../templateLoader'

/** What every ready sandbox is made with, the sleep times as its compose file has them */
export interface PoolSpec { runtime: string; template: string; limits: Limits; idleTimeout: string; deepSleepAfter: string }

/** Neither services nor a before_script: nothing in it depends on who it is for */
export const POOL_TEMPLATE = 'empty'

/** The server's defaults, as a user's create without any setting gets them (services/sandboxCreate.ts) */
export async function poolSpec(): Promise<PoolSpec> {
  const runtime = await (await import('../../defaultRuntime')).defaultRuntime()
  return { runtime, template: POOL_TEMPLATE, limits: clampToHost(resourceDefaults().limits, await hostResources()), ...writtenSleep(loadTemplate(POOL_TEMPLATE), NOBODY) }
}
