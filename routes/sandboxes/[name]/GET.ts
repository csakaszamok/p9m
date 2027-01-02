import { beingCreated } from '../../../services/finishingCreates'
import { allowFields, type AllowFields } from '../../../services/appProbe'
import { appsDomain } from '../../../services/domains'
import { requirePrincipal } from '../../../services/principal'
import { throwSignIn } from '../../../services/login/asCaller'
import { getOwnedSandbox } from '../../../services/access'
import { hasDocker } from '../../../services/capabilities'
import { noDockerResponse } from '../../../services/noDocker'
import { sleepTimes } from '../../../services/sleepTimes'
import { publicTcpPorts, rememberedTcpPorts } from '../../../services/tcpNames'
import { sleepSettingsOf } from '../../../services/sleepSettings'
import { rawNameOf } from '../../../services/naming'
import { sshKeyCount, hasGeneratedKey, sshHostKeys } from '../../../services/sandboxSsh'
import { claudeCodeInfo } from '../../../services/claudeCode'
import { claudeLoginOf } from '../../../services/claudeLogin'
import { limitsOf } from '../../../services/resourceSettings'
import { appLinksForView, rememberedApps } from '../../../services/appLinks'
import { appStatuses } from '../../../services/appProbe'
import { dockerAccessNow, noKeysResponse } from '../../../services/dockerByCertificate'
import { rememberedHub, refreshHub } from '../../../services/hub/list'
import { lastRunningOf } from '../../../services/lastRunning'
import { hubEnabled, hubUrl } from '../../../services/hub/config'
import { mountsOf, hostMountRoots } from '../../../services/hostMounts'
import { readGrants, alsoHosts, inactiveGrants, activeGrants } from '../../../services/appNames'
import { listedState, markStarted } from '../../../services/sandboxView'
import { executor } from '../../../services/executor'
import { lockView } from '../../../services/lock'
import { titleOf } from '../../../services/title'
import { publicHost, publicScheme, publicTcp, withPublicPorts } from '../../../services/publicPorts'
import { userUrl } from '../../../services/userHost'
import { audited } from '../../../services/audit/audited'
import { wakeTimesOf } from '../../../services/wakeTimes'

export const openapi = {
  mcp: { name: 'get_sandbox' },
  summary: 'Get sandbox details',
  tags: ['sandboxes'],
  security: [{ bearerAuth: [] }],
  parameters: [{ name: 'include_keys', in: 'query', required: false, description: "true: also the Docker client certificates and private key (ca_cert, client_cert, client_key). Leave it out for an agent: the Claude Code plugin's setup_project_dir writes them to disk without them passing through the model", schema: { type: 'boolean' } }],
  responses: {
    200: { description: 'Sandbox record (title, when it has one: what its owner calls it, for people only; the Docker client keys only with include_keys=true); docker_access: { host, port, state } of its Docker daemon, port only where it is not 443, and certificate: true where it takes a client certificate of this server and no Docker keys; apps: each link with answers true/false (null when not running) and access (p9m.access: public, certificate, domain, invited or owner; access_invalid when its label is not one; for invited, allow: its p9m.allow, allow_invalid when that label is not valid, invited_needs_hub when the Hub is off; allow_ignored: p9m.allow on an app that is not invited); apps_stale: true when the sandbox runs but did not answer just now (a busy server), and apps are the ones it last had; starting: true after it started, until its apps have all answered (at most 90 s): one that does not answer yet is on its way; mounts: the host folders mounted into it (the admin also gets host_mount_roots); app_names: the names without its prefix the admin granted it (app_names_inactive: those that clash now, with the reason); apps[].also: the short addresses an app answers at; claude_code: { address, user, host_keys } of its claude-code container (the SSH session of the Claude desktop app; address <raw>-claude-code-tcp.<domain>:443, or the server\'s other HTTPS port, user agent, host_keys the public host key lines to trust), or null until the files of that container are prepared; claude_login: { stored, checked_at }: whether the last check (about once a minute while it runs and is looked at) found a long-lived Claude login in its claude-code or claude container, or null before the first; last_prune: { at, line } of the last \"[p9m-prune]\" line its container logged when it stopped (what the cleaning of its inner Docker freed), or null; prune_total: { bytes, since }: what all its cleanings freed together, since the first one counted, or null; created_in_ms: how long its create took, until its apps answered (none for one made before 0.18.2); backup (only while backups are on on the server): { enabled, last_success, problem, note }, the rest in GET /sandboxes/:name/backups; locked (only when it is): { role, at, by } (an admin\'s: only an admin unlocks it, and by is for admins): once it sleeps nothing wakes it; lock_page: where its owner, signed in in the browser, locks and unlocks it (no token can): give them the link; egress_page: where its owner, signed in, sees and allows its outgoing traffic (no token can): give them that link when a connection is refused; wake_s (only once a wake was measured): { sleep, deep_sleep }, how long its last wakes (up to 5) from sleep and from deep sleep took on average, in seconds (until its containers run; its apps may take longer), each only once measured; disk as in the list: used is the total it keeps on the host, parts what it is made of' },
    401: { description: 'Unauthorized' },
    404: { description: 'Sandbox not found' },
    409: { description: 'include_keys=true where nobody gets in without a client certificate: that opens its Docker, and no keys are given out' }
  }
}

export default audited('GET sandboxes/[name]', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  const name = new URL(req.url).pathname.split('/')[2]
  try {
    const sandbox = await getOwnedSandbox(p, name)
    // Whether each app answers (only a running sandbox is asked; never through Traefik/Sablier)
    // The Docker client keys only when asked for: a private key in an answer goes into an agent's context and transcript
    const withKeys = new URL(req.url).searchParams.get('include_keys') === 'true'
    // The keys are the sandbox Docker's: one without Docker has none
    if (withKeys && !hasDocker(sandbox.name)) return noDockerResponse()
    const { app_services, ...info } = sandbox
    const none = withKeys ? noKeysResponse() : null
    if (none) return none
    if (withKeys) Object.assign(info, await executor().call(p, 'inner.keys', { name }))
    // apps_stale (from getSandbox): frps or its inner Docker did not answer just now, these are the apps it last had
    const apps = sandbox.status === 'running'
      ? await appStatuses(name, (await appLinksForView(name)).links)
      : withRememberedAccess(name, sandbox.tunnel_urls.map(url => ({ url, port: null, service: app_services?.[url] ?? null, answers: null })))
    // Every app answers: it has started, whatever the time since
    if (info.starting && !info.apps_stale && apps.every(a => a.answers !== false)) {
      delete info.starting
      const startedAt = (await listedState(p, name))?.startedAt
      if (startedAt) markStarted(name, startedAt)
    }
    // Asleep: the ports it had when it last ran (a connection wakes it). Not a hidden container's (the claude-code
    // container's SSH, which is in claude_code): routed, but no row of the console
    const tcp = (sandbox.status === 'running' ? await publicTcpPorts(name).catch(() => []) : rememberedTcpPorts(name) ?? []).filter(p => !p.hidden)
    const tcp_urls = tcp.map(p => publicTcp(p.host))
    // port: the container's own port, so a client can tell Postgres from SSH (the name may not say)
    const tcp_addresses = tcp.map(p => ({ address: publicTcp(p.host), port: p.privatePort, ...(p.user ? { user: p.user } : {}) }))
    const domain = appsDomain()
    // Everything above goes by the apps' names; the answer has their public port too
    const out = (host: string) => publicHost(host, publicScheme())
    // Which of its apps are on the Hub (what the Hub list last read), and published ones with no web address
    // Running (and the Hub on): read live, so the marker follows a new or removed label at once
    const remembered = hubEnabled() && sandbox.status === 'running'
      ? await refreshHub(name).catch(() => rememberedHub(name))
      : rememberedHub(name)
    const hub = { enabled: hubEnabled(), url: hubEnabled() ? hubUrl() : null, published: remembered?.apps.map(a => out(a.id)) ?? [], unlinked: remembered?.unlinked ?? [], bad_image: remembered?.bad_image ?? [], owner_only: remembered?.owner_only ?? [] }
    // Not running: when it last ran (asleep: its container's stop time; deep sleep: remembered, or estimated)
    const last = await lastRunningOf(name, sandbox.status)
    const { last: last_prune, total: prune_total } = await executor().call(p, 'sandbox.lastPrune', { name })
    const backup = await executor().call(p, 'backup.config', {}) ? await executor().call(p, 'backup.brief', { name }) : null
    const ssh = sandbox.ssh ? { address: publicTcp(`${rawNameOf(name) ?? name}-shell-tcp.${domain}`), user: 'root', keys: sshKeyCount(name), generated_key: hasGeneratedKey(name), host_keys: sshHostKeys(name) } : null
    // Being created: its half-made containers would read as asleep or deep sleep
    const locked = lockView(name, p), title = titleOf(name)
    // What the last check found; the next one runs on its own (at most one a minute), and never wakes a sandbox
    const withClaude = hasDocker(name)
    if (withClaude && sandbox.status === 'running') void executor().call(p, 'claudeLogin.refresh', { name }).catch(() => {})
    const wake_s = wakeTimesOf(name)
    const names = [name]
    const [busy, usage, disk] = await Promise.all([executor().call(p, 'sandbox.busy', { name }), executor().call(p, 'sandbox.usage', { names }), executor().call(p, 'sandbox.disk', { names })])
    return Response.json({ ...withPublicPorts(info), ...(title ? { title } : {}), ...(locked ? { locked } : {}), lock_page: `${userUrl()}/sandboxes/${encodeURIComponent(name)}/lock-page`, egress_page: `${userUrl()}/sandboxes/${encodeURIComponent(name)}/egress-page`, ...(beingCreated(name, busy) ? { status: 'creating' } : {}), ...(busy?.stack ? { starter_stack: { since: new Date(busy.stack.since).toISOString(), for_s: Math.max(0, Math.round((Date.now() - busy.stack.since) / 1000)), ...(busy.stack.error ? { error: busy.stack.error } : {}) } } : {}), ...(wake_s ? { wake_s } : {}), ...(await sleepTimes(name)), idle_timeout: sleepSettingsOf(name).idle_timeout ?? null, tcp_urls, tcp_addresses, apps: apps.map(a => ({ ...a, url: out(a.url), ...('also' in a && a.also ? { also: a.also.map(out) } : {}) })), ssh, claude_code: claudeCodeInfo(name), claude_login: withClaude ? claudeLoginOf(name) : null, docker_access: dockerAccessNow(name, sandbox.status), limits: limitsOf(name), disk: disk[name], usage: sandbox.status === 'running' ? usage[name] : null, hub, last_running_at: last.at, last_running_estimated: last.estimated, last_prune, prune_total, mounts: mountsOf(name), app_names: readGrants(name), app_names_inactive: inactiveGrants(name), ...(p.role === 'admin' ? { host_mount_roots: hostMountRoots() } : {}), ...(backup ? { backup } : {}) })
  } catch (err) {
    throwSignIn(err)
    const msg = err instanceof Error ? err.message : 'error'
    if (msg.includes('not found')) return Response.json({ error: msg }, { status: 404 })
    return Response.json({ error: msg }, { status: 500 })
  }
})

/** Asleep: each app's p9m.access as it was when it last ran */
function withRememberedAccess<T extends { url: string }>(name: string, apps: T[]): Array<T & { access?: string; access_invalid?: true } & AllowFields> {
  const seen = new Map((rememberedApps(name) ?? []).map(l => [l.url, l]))
  return apps.map(a => {
    const l = seen.get(a.url)
    return l ? { ...a, ...(l.project ? { project: l.project } : {}), access: l.access, ...(l.access_invalid ? { access_invalid: true as const } : {}), ...allowFields(l), ...(alsoHosts(l, activeGrants(name)).length ? { also: alsoHosts(l, activeGrants(name)) } : {}) } : a
  })
}

