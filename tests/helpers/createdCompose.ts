import path from 'node:path'
import yaml from 'js-yaml'
import { applyVars } from '../../services/executor/sandboxOps'
import { loadRuntime } from '../../services/runtimeLoader'

export const RUNTIMES = ['kata', 'qemu', 'sysbox', 'sysbox-vm'] as const

/** A sandbox's compose file as the create writes it from the real runtime: its times are not quoted, a $ in the owner is $$ */
export const createdCompose = (name: string, owner: string, created: string, runtime: string = 'sysbox'): string =>
  applyVars(loadRuntime(runtime, path.join(process.cwd(), 'runtimes')).docker_compose, { name, runtime_name: runtime, template_name: 'empty', compose_source: 'template', created_at: created, owner: JSON.stringify(owner) })

/** The same after one of the services that change a compose file (limits, sleep settings, migrations) */
export const rewritten = (text: string): string => yaml.dump(yaml.load(text), { lineWidth: -1 })
