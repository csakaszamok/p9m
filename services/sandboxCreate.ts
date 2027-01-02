import { cleanTitle } from './title'
import { runtimeAllowed } from './allowedRuntimes'
import { byAdminScript } from './login/context'
import { RAW_NAME } from './naming'
import { sandboxService } from './sandbox'
import { withPublicPorts } from './publicPorts'
import { withoutDeadKeys } from './dockerByCertificate'
import { reserveSandboxSlot } from './quota'
import yaml from 'js-yaml'
import { isAdmin } from './canAccess'
import { hostMountRoots, MountError, mountsOff, ownTargets, validateMounts, type HostMount } from './hostMounts'
import { normalizeIdleTimeout, normalizeDeepSleepAfter, sleepLimitError } from './sleepSettings'
import type { Principal } from './principal'
import { listTemplates, loadTemplate } from './templateLoader'
import { templateMissing } from './templateArch'
import { listRuntimes, oldRuntime, readRuntime } from './runtimeLoader'
import { parsePublicKey } from './sshKeyFormat'
import { checkLimits, parseDiskLimit, resourceDefaults, clampToHost } from './resources'
import { executor, systemCaller } from './executor'
import { hostInfo } from './hostInfo'
import { memoryTooSmall } from './capacity'
import { createFailed } from './metrics/counters'
import { recordSandboxCreated } from './userStats'
import { isAdminOwner, signInAllowed } from './allowlist'
import { defaultTemplateName } from './defaultTemplate'
import { archOfData, retiredDefault, retiredRefusal, templateForData } from './retiredTemplates'
import { throwSignIn } from './login/asCaller'
import { CREATOR_MAX } from './login/seal'

/** A new sandbox is named by the server: refused, not ignored, so that no script goes on with a name it did not get */
export const NAME_REFUSED = 'name is not taken any more: the server names a new sandbox, so leave name out; the answer has it'

/** POST /sandboxes for this principal and body; /activate creates a new sandbox for Claude Code through it too.
 * A name comes only with restoreJob, a restore as new's (services/restoreAsNew.ts; never from a request's body), and from
 * restore-backups.mjs after a lost server, which makes each sandbox under the name its backup has */
export async function createSandboxRequest(p: Principal, body: Record<string, unknown>, { restoreJob }: { restoreJob?: string } = {}): Promise<Response> {
  // A restore goes on when whoever asked for it signed out: only facts of the host are asked for here
  const asks = restoreJob === undefined ? p : systemCaller('summary')
  const { name, runtime, template, ssh_keys, cpus, memory, disk, create_inner_stack, stack_in_background, idle_timeout, deep_sleep_after, title } = body as { title?: unknown; stack_in_background?: unknown; name?: string; runtime?: unknown; template?: unknown; ssh_keys?: unknown; cpus?: unknown; memory?: unknown; disk?: unknown; create_inner_stack?: boolean; idle_timeout?: unknown; deep_sleep_after?: unknown }

  // The admin can make one for someone else (a copy of their sandbox, scripts/clone-sandbox.mjs); it counts as the admin's create
  const requestedOwner = body.owner
  if (requestedOwner !== undefined) {
    if (p.role !== 'admin' || p.sandbox !== undefined) return Response.json({ error: 'Only the admin can name an owner' }, { status: 403 })
    if (typeof requestedOwner !== 'string' || !requestedOwner.trim()) return Response.json({ error: 'owner must be a non-empty string' }, { status: 400 })
    if (!isAdminOwner(requestedOwner) && !signInAllowed(requestedOwner)) return Response.json({ error: `${requestedOwner} cannot sign in to this server` }, { status: 400 })
  }
  const owner = typeof requestedOwner === 'string' ? requestedOwner.trim() : p.sub

  const fromBackup = restoreJob === undefined && 'name' in body && byAdminScript()
  if (restoreJob === undefined && 'name' in body && !fromBackup) return Response.json({ error: NAME_REFUSED }, { status: 400 })
  // It comes from the repository, which somebody else may have written
  if (fromBackup && (typeof name !== 'string' || !RAW_NAME.test(name))) return Response.json({ error: 'name must be 1-63 lowercase alphanumeric/underscore/hyphen characters' }, { status: 400 })

  const called = cleanTitle(title)
  if ('error' in called) return Response.json({ error: called.error }, { status: 400 })

  // A mount hands a host folder to whoever owns the sandbox: the admin's only, as one added later
  if ('mounts' in body && !isAdmin(p)) return Response.json({ error: 'only the administrator can mount host folders' }, { status: 403 })

  // As at PATCH: a user raising their own would make it mean nothing. A restore's is what the admin gave the sandbox in its backup
  if (disk !== undefined && !isAdmin(p) && restoreJob === undefined) return Response.json({ error: 'only the administrator can set a disk limit' }, { status: 403 })
  const diskLimit = disk === undefined ? undefined : parseDiskLimit(disk)
  if (diskLimit === null) return Response.json({ error: 'disk must look like 20g, at least 1g' }, { status: 400 })

  // It could not reach one more, so none is made
  if (p.creator && p.creator.length >= CREATOR_MAX) return Response.json({ error: `this token's list of sandboxes is full (${CREATOR_MAX}): delete one first` }, { status: 409 })

  // A sandbox starts from its template as it is: the starter stack cannot be replaced or edited, at the create or later.
  // Apps go in afterwards, through the sandbox's Docker (docker, SSH or an agent), like anything else
  if ('compose' in body) {
    return Response.json({ error: "compose was removed: a sandbox starts with its template's stack as it is; deploy your own apps afterwards with docker, SSH or an agent (docs: agent-guide.md)" }, { status: 400 })
  }

  if ('ttl' in body) {
    return Response.json({ error: 'ttl was removed: sandboxes only sleep when idle, use idle_timeout (e.g. "30m")' }, { status: 400 })
  }

  // Ends up verbatim in compose labels, so only allow a plain Go duration (or 0 / off = never).
  const idle = idle_timeout === undefined ? undefined : normalizeIdleTimeout(idle_timeout)
  if (idle === null) {
    return Response.json({ error: 'idle_timeout must look like 30s, 15m, 2h or 1d, or 0 / off for never' }, { status: 400 })
  }
  const deep = deep_sleep_after === undefined ? undefined : normalizeDeepSleepAfter(deep_sleep_after)
  if (deep === null) {
    return Response.json({ error: 'deep_sleep_after must look like 30m, 12h or 7d, or 0 / off for never' }, { status: 400 })
  }
  // The server's limits for users (SANDBOX_MAX_IDLE_TIMEOUT, SANDBOX_MAX_DEEP_SLEEP_AFTER); a template's default is cut to them
  const tooLong = sleepLimitError({ idle_timeout: idle, deep_sleep_after: deep }, p.role)
  if (tooLong) return Response.json({ error: tooLong }, { status: 400 })

  if (runtime !== undefined && typeof runtime !== 'string') {
    return Response.json({ error: 'runtime must be a string' }, { status: 400 })
  }
  if (template !== undefined && typeof template !== 'string') {
    return Response.json({ error: 'template must be a string' }, { status: 400 })
  }
  // The defaults are checked too: a stale DEFAULT_TEMPLATE (e.g. the removed dind-standard) is a 400, not a 500
  const runtimeName = runtime ?? (await hostInfo(asks, ['defaultRuntime'])).defaultRuntime
  const asked = template ?? defaultTemplateName()
  // A copy's or a restore's stack comes with its data, so a template removed since does for it. Anyone else is told what to take
  const templateName = template !== undefined && create_inner_stack === false ? templateForData(asked) ?? asked : asked
  if (!listRuntimes().some(r => r.name === runtimeName)) {
    return Response.json({ error: oldRuntime(runtimeName) ?? 'Unknown runtime' }, { status: 400 })
  }
  if (!runtimeAllowed(runtimeName)) {
    const why = runtime === undefined ? `the default runtime (${runtimeName}) is not allowed on this server` : `${runtimeName} is not allowed on this server`
    return Response.json({ error: `${why} (ALLOWED_RUNTIMES): pick one of GET /runtimes` }, { status: 400 })
  }
  const missing = (await hostInfo(asks, ['runtimeMissing'], runtimeName)).runtimeMissing
  if (missing) return Response.json({ error: missing }, { status: 400 })
  if (!listTemplates().some(t => t.name === templateName)) {
    return Response.json({ error: (template === undefined ? retiredDefault() : retiredRefusal(templateName)) ?? 'Unknown template' }, { status: 400 })
  }
  let mounts: HostMount[] | undefined
  if ('mounts' in body) {
    const off = mountsOff()
    if (off) return Response.json({ error: off }, { status: 409 })
    const checked = validateMounts(body.mounts, { roots: hostMountRoots(), own: ownTargets(yaml.dump(readRuntime(runtimeName).docker_compose)) })
    if (typeof checked === 'string') return Response.json({ error: checked }, { status: 400 })
    mounts = checked
  }
  const chosen = loadTemplate(templateName)
  const noImage = await templateMissing(archOfData(asked, chosen), asks)
  if (noImage) return Response.json({ error: noImage }, { status: 400 })
  // Its stack needs it: a copy or a restore, made without the stack, comes without the folder, and the admin mounts it again
  if (chosen.needs_mount && create_inner_stack !== false && !mounts?.some(m => m.target === chosen.needs_mount)) {
    return Response.json({ error: `the template ${templateName} needs a host folder on ${chosen.needs_mount}: give it in mounts (admin only)` }, { status: 400 })
  }
  // e.g. the empty template: no services, so no starter stack
  const templateServices = (chosen.compose as { services?: unknown }).services
  const hasServices = !!templateServices && typeof templateServices === 'object' && Object.keys(templateServices).length > 0
  // A template's services run on the sandbox's Docker: a runtime without one takes only a template without services
  if (hasServices && listRuntimes().find(r => r.name === runtimeName)?.capabilities?.docker === false) {
    return Response.json({ error: 'this runtime runs no Docker: only the empty template' }, { status: 400 })
  }
  const innerStack = hasServices && create_inner_stack !== false
  if (stack_in_background !== undefined && typeof stack_in_background !== 'boolean') return Response.json({ error: 'stack_in_background must be true or false' }, { status: 400 })
  let sshKeys: string[] | undefined
  if (ssh_keys !== undefined) {
    if (!Array.isArray(ssh_keys) || ssh_keys.some(k => typeof k !== 'string')) return Response.json({ error: 'ssh_keys must be a list of public keys' }, { status: 400 })
    if (ssh_keys.length > 10) return Response.json({ error: 'at most 10 ssh_keys' }, { status: 400 })
    sshKeys = []
    for (const [i, k] of (ssh_keys as string[]).entries()) {
      const parsed = parsePublicKey(k)
      if ('error' in parsed) return Response.json({ error: `ssh_keys[${i}]: ${parsed.error}` }, { status: 400 })
      sshKeys.push(parsed.comment ? `${parsed.line} ${parsed.comment}` : parsed.line)
    }
  }

  // Users up to SANDBOX_MAX_*, the admin up to the host; what is not given gets the default
  const def = resourceDefaults()
  const host = (await hostInfo(asks, ['resources'])).resources
  const lim = checkLimits({ cpus, memory }, p.role, { ceiling: def.ceiling, host })
  if (!lim.ok) return Response.json({ error: lim.error }, { status: lim.status })
  const base = clampToHost(def.limits, host)
  const limits = { cpus: lim.cpus ?? base.cpus, memory: lim.memory ?? base.memory }
  // The default (SANDBOX_MEMORY) too: a qemu container with less never boots its VM
  const tooSmall = memoryTooSmall(runtimeName, limits.memory)
  if (tooSmall) return Response.json({ error: tooSmall }, { status: 400 })

  const slot = await reserveSandboxSlot(p)
  if (!slot.ok) {
    return Response.json({ error: slot.scope === 'room' && slot.message ? slot.message
      : slot.scope === 'server'
      ? `The server is full (${slot.limit} sandboxes running): ask the administrator.`
      : `${slot.limit} running sandbox${slot.limit === 1 ? '' : 'es'} allowed: put one to sleep first (Sleep in its panel), then create a new one.` }, { status: 409 })
  }

  try {
    // The executor picks the name; a restore has its own
    const result = await sandboxService.createSandbox(p, { ...(restoreJob !== undefined || fromBackup ? { rawName: name } : {}), innerStack, ...(innerStack && stack_in_background ? { stackInBackground: true } : {}), idleTimeout: idle, deepSleepAfter: deep, owner, template: templateName, runtime: runtimeName, sshKeys, limits, ...(diskLimit !== undefined ? { disk: diskLimit } : {}), ...(mounts ? { mounts } : {}), ...(restoreJob ? { restoreJob } : {}) })
    recordSandboxCreated(owner)
    // It is made: without its title it is a whole sandbox all the same
    if (called.title) await executor().call(p, 'sandbox.setTitle', { name: result.name, title: called.title })
      .catch(err => { called.title = ''; console.warn(`[title] ${result.name}: made, but its title could not be written: ${err instanceof Error ? err.message : err}`) })
    return Response.json({ ...withPublicPorts(withoutDeadKeys(result)), ...(called.title ? { title: called.title } : {}) }, { status: 201 })
  } catch (err) {
    // Before anything was made: a 503 or a 401 (webAnswer.ts)
    throwSignIn(err)
    const msg = err instanceof Error ? err.message : 'Unknown error'
    console.error('[POST /sandboxes] error:', err instanceof Error ? err.stack : err)
    // A host folder asked for here, or one its runtime file mounts, that may not be mounted so (executor/createMounts.ts, hostFolders.ts)
    if (err instanceof MountError) return Response.json({ error: msg }, { status: err.status })
    if (msg.includes('already exists') || msg.includes('conflicts with an existing sandbox') || msg.includes("would take Purgatorium's own address") || ['CLEANING_UP', 'NAME_OWNED'].includes((err as { code?: string } | null)?.code ?? '')) return Response.json({ error: msg }, { status: 409 })
    createFailed(err)
    if ((err as { status?: unknown } | null)?.status === 503 || msg.includes('No free ports') || msg.includes('No free subnet') || msg.includes('No free sandbox name')) return Response.json({ error: msg }, { status: 503 })
    // The egress firewall wanted but not ready (gateways.ts egressPendingWhy): never made without its gateway
    if (msg.startsWith("Purgatorium's egress firewall is ")) return Response.json({ error: msg }, { status: 503 })
    if (msg.includes('fully subnetted')) return Response.json({ error: 'No free Docker networks available — run docker network prune' }, { status: 503 })
    return Response.json({ error: msg }, { status: 500 })
  } finally {
    slot.release()
  }
}
