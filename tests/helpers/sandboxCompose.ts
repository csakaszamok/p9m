import fs from 'node:fs'
import path from 'node:path'
import yaml from 'js-yaml'
import { applyVars } from '../../services/executor/sandboxOps'
import { loadRuntime } from '../../services/runtimeLoader'
import { withSystemVolume } from '../../services/executor/systemBase'
import { withLogLimits } from '../../services/logMigration'
import { withoutStartInterval } from '../../services/healthcheckCompat'
import { stampCapabilities } from '../../services/capabilities'
import { withGateway, type ComposeDoc } from '../../services/egress/compose'
import { allocateSubnet } from '../../services/subnetPool'
import { withMounts } from '../../services/hostMounts'
import { withLimits } from '../../services/resources'
import { withBinds } from './composeBodies'

export const RUNTIME_NAMES = ['gvisor', 'kata', 'qemu', 'sysbox', 'sysbox-vm'] as const
/** Those 0.25.0 had: what was recorded or saved of it */
export const OLD_RUNTIME_NAMES = ['kata', 'qemu', 'sysbox', 'sysbox-vm'] as const
export const HOST_SANDBOXES = '/srv/p9m/opt/sandboxes'
export const VM_BASE = `sha256.${'a'.repeat(64)}.165536.165536`
const BLOCK = allocateSubnet('10.213.0.0/16', ['10.213.0.0/28'])!

/** What the create puts in for a runtime file's ${…} */
export const varsOf = (name: string, more: Record<string, string> = {}): Record<string, string> => ({
  name, raw_name: name.replace(/^p9m-/, ''), runtime_name: 'x', template_name: 'empty', compose_source: 'template', created_at: '2026-12-22T10:00:00.000Z',
  sandbox_path: `admin/${name}`, files_volume: 'p9m_sandboxes', system_dir: `/var/lib/docker/volumes/${name}_system/_data`, host_domain: 'apps.example.com', frp_token: 'aa', frps_api_auth: `p9m:${'0a'.repeat(16)}`,
  registry_host: 'registry.example.com', ui_host: 'console.example.com', user_host: 'sbx.example.com', idle_timeout: '30m', deep_sleep_after: '7d', owner: JSON.stringify('admin'),
  cpus: '2', memory: '4294967296', disk_mb: '20480', sleep_prune: 'on', system_base: `/var/lib/docker/volumes/p9m_base_${VM_BASE}/_data`,
  ...BLOCK, ...more,
})

/** A new sandbox's compose file, made by the code of the create (services/executor/sandboxOps.ts), from a shipped runtime */
export function newCompose(runtimeName: string, name: string, o: { gateway?: boolean; oldEngine?: boolean; vars?: Record<string, string> } = {}): string {
  const runtime = loadRuntime(runtimeName, path.join(process.cwd(), 'runtimes'))
  const doc = structuredClone(withLogLimits(o.oldEngine ? withoutStartInterval(runtime.docker_compose) : runtime.docker_compose))
  stampCapabilities(doc, runtime.capabilities)
  if (runtimeName === 'sysbox-vm') withSystemVolume(doc, 'p9m')
  const vars = varsOf(name, { runtime_name: runtimeName, ...o.vars })
  if (o.gateway) withGateway(doc as ComposeDoc, name, { network: runtime.egress!.network, block: BLOCK, egressIp: '10.214.1.7', via: '10.214.0.1', own: vars.sandbox_path })
  return applyVars(doc, vars)
}

/** A sandbox's file as the settings leave it: a folder of the root /mnt/disk that is written to, the root itself read-only, other limits */
export const changedCompose = (compose: string): string => withLimits(withMounts(compose, [
  { host: '/mnt/disk/a b/media', target: '/mnt/media', readonly: false }, { host: '/mnt/disk', target: '/mnt/all', readonly: true },
], { stack: 'p9m', roots: ['/mnt/disk'] }), { cpus: 1.5, memory: 3 * 1024 ** 3 })

/** One an earlier release made, from its runtime file's text */
export const oldCompose = (runtimeText: string, name: string, vars: Record<string, string> = {}): string =>
  applyVars((yaml.load(runtimeText) as { docker_compose: Record<string, unknown> }).docker_compose,
    varsOf(name, { host_users_dir: `${HOST_SANDBOXES}/admin`, sandbox_dir: `${HOST_SANDBOXES}/admin/${name}`, ...vars }))

/** What 0.25.0 made of its runtime (its own files: tests/services/dockerFilter/fixtures), its gateway and its files as binds */
export function compose025(runtimeName: string, name: string, o: { gateway?: boolean; sandboxes?: string; vars?: Record<string, string> } = {}): string {
  const file = path.join(process.cwd(), `tests/services/dockerFilter/fixtures/runtime-v0.25.0-${runtimeName}.yaml`)
  const runtime = yaml.load(fs.readFileSync(file, 'utf8')) as { docker_compose: Record<string, unknown>; capabilities?: unknown; egress: { network: 'macvlan' | 'bridge' } }
  const doc = structuredClone(withLogLimits(runtime.docker_compose))
  stampCapabilities(doc, loadRuntime(runtimeName, path.join(process.cwd(), 'runtimes')).capabilities)
  const sandboxes = o.sandboxes ?? HOST_SANDBOXES, dir = `${sandboxes}/admin/${name}`
  if (o.gateway) withGateway(doc as ComposeDoc, name, { network: runtime.egress.network, block: BLOCK, egressIp: '10.214.1.7', via: '10.214.0.1', own: `admin/${name}` })
  return withBinds(applyVars(doc, varsOf(name, { runtime_name: runtimeName, sandbox_dir: dir, system_base: `${sandboxes}/.Bases/${VM_BASE}`, ...o.vars })), dir)
}
