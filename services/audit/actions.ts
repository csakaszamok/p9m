/** Who the actor is: the request's principal, the handler's setAuditActor (ANONYMOUS without a call), or nobody. */
export type ActorHow = 'principal' | 'handler' | 'anonymous'

export type ActionEntry =
  | { audit: false; why: string }
  | {
    action: string
    /** param: the route's [param] holding the target's name */
    target?: { kind: string; param?: string }
    /** The only detail keys kept */
    detail?: string[]
    actor?: ActorHow
    /** Whether an event is written at all, from the status and the request's URL */
    only?: (status: number, url: URL) => boolean
  }

const off = (why: string): ActionEntry => ({ audit: false, why })
const sandbox = { kind: 'sandbox', param: 'name' }
const PAGE = 'a page: its HTML holds no sandbox data or secret, what it does goes through other routes'
const SIGN_IN = 'recorded where the sign-in is decided (login.admin, login.oidc)'

/** Every route, keyed 'METHOD route dir' (e.g. 'POST sandboxes/[name]/stop'): an action, or why it is not audited. */
export const ACTIONS: Record<string, ActionEntry> = {
  // Pages, assets and internal endpoints
  'GET about': off('a public page: the license notices and the source offer'),
  'GET invite': off('a page: the steps to put a certificate on a device; the certificate is POST invite'),
  'GET activate': off('a page: the approval form for a device code; the decision is POST activate'),
  'GET admin': off(PAGE),
  'GET index': off(PAGE),
  'GET login': off('a page: the sign-in form; the sign-in itself is recorded where it is decided (login.admin)'),
  'GET backups': off('a page: the backups list (dates and sizes); what it does is POST backups'),
  'GET desktop/choose': off('a page: the sandbox picker of a desktop session request; the choice is POST desktop/choose'),
  'GET settings/ssh-keys': off(PAGE),
  'GET settings/keys': off(PAGE),
  'GET settings/tokens': off(PAGE),
  'GET settings/certificates': off(PAGE),
  'GET archived': off('a page; its data comes from GET /archives'),
  'GET settings/audit': off('a page; its data comes from GET /audit'),
  'GET settings/egress': off('a page; its data comes from GET egress/settings and egress/waiting'),
  'GET assets/[file]': off('static files of the web UI'),
  'GET traefik/access': off("internal: Traefik's configuration poll on the internal network"),
  'GET wake': off("polled by the waiting page: the wake itself is recorded as sandbox.wake, once per wake that starts"),
  'GET wake/ready': off('a poll of the waiting page: only whether an app answers yet'),
  'GET sandboxes/[name]/terminal': off('the page only: opening the terminal is recorded at its websocket (terminal.open)'),

  // Sign-in and the registry: recorded where it is decided
  'POST login': off(SIGN_IN),
  'GET auth/callback': off(SIGN_IN),
  'GET auth/oidc': off(SIGN_IN),
  'GET auth/app': off(SIGN_IN),
  'GET auth/app/start': off(SIGN_IN),
  'GET v2/auth': off('the handler records its own events: a refused login (registry.login) and a token with push rights (registry.push_token); pull-only tokens are not recorded'),
  'POST registry/notify': off('the handler records its own events: one registry.push per pushed version the registry reports'),
  'POST logout': { action: 'logout' },

  // The whole server, by the scripts beside it
  'POST pause': { action: 'server.pause', detail: ['paused', 'failed'] },
  'POST resume': { action: 'server.resume', detail: ['started', 'failed'] },

  // Polls and lists that hold no secret
  'GET me': off('who the caller is, their quota and preferences: no secret'),
  'GET me/active': off("a poll: the browser session's idle time left"),
  'POST me/active': off("the browser session's idle timer, renewed on the user's clicks: neither access nor data"),
  'PUT me/theme': off("a display preference of the caller's own"),
  'PUT me/view': off("a display preference of the caller's own"),
  'GET overview': off('a poll: counts and states of sandboxes, no secret'),
  'GET runtimes': off('the list of runtimes: no secret'),
  'GET templates': off('the list of templates: no secret'),
  'GET templates/[name]': off("a template's description: no sandbox data, no secret"),
  'GET sandboxes': off("the caller's sandboxes and their states: no secret"),
  'GET sandboxes/summary': off('a poll: counts and states of sandboxes, no secret'),
  // A poll of a sandbox's state (its panel asks it often): recorded only when it asks for the Docker client keys,
  // under the same condition the handler gives them out
  'GET sandboxes/[name]': { action: 'sandbox.docker_keys.read', target: sandbox, only: (_status, url) => url.searchParams.get('include_keys') === 'true' },
  'GET sandboxes/[name]/containers': off("a list of a sandbox's containers and their states: no secret"),
  'GET sandboxes/[name]/volumes': off("a list of a sandbox's volumes: names and sizes, no content"),
  'GET sandboxes/[name]/ports': off("a sandbox's app ports and who may open them: no secret"),
  'GET sandboxes/[name]/mounts': off("a list of a sandbox's host mounts: no content"),
  'GET sandboxes/[name]/backups': off("a list of a sandbox's backups: dates and sizes, no content"),
  'GET sandboxes/[name]/registry': off("a list of a sandbox's registry images and their scan results (masked)"),
  'GET sandboxes/[name]/copy-consent': off("a page for the sandbox's owner: the consent form; the decision is POST copy-consent"),
  'GET sandboxes/[name]/lock-page': off("a page for the sandbox's owner: whether it is locked; the decision is POST lock-page or unlock-page"),
  'GET ssh-keys': off("the caller's SSH public keys: no secret"),
  'GET desktop/sessions/[id]': off("a poll: the desktop app asks whether its session request is ready"),
  'POST sandboxes/[name]/keep-awake': off('keeps a running sandbox from its idle sleep a while: neither access nor data'),

  // Sandboxes
  // The target names the sandbox made
  'POST sandboxes': { action: 'sandbox.create', detail: ['template', 'runtime', 'mounts'] },
  'GET archives': off('a list of archived sandboxes: names, dates and sizes'),
  // For good; what else of it went
  'DELETE archives/[id]': { action: 'archive.delete', detail: ['images', 'backups', 'size'] },
  'DELETE sandboxes/[name]': { action: 'sandbox.delete', target: sandbox, detail: ['archived'] },
  'PATCH sandboxes/[name]': { action: 'sandbox.update', target: sandbox, detail: ['idle_timeout', 'deep_sleep_after', 'cpus', 'memory', 'disk'] },
  'POST sandboxes/[name]/start': { action: 'sandbox.start', target: sandbox, detail: ['sleep'] },
  'POST sandboxes/[name]/stop': { action: 'sandbox.stop', target: sandbox },
  'POST sandboxes/[name]/restart': { action: 'sandbox.restart', target: sandbox },
  'POST sandboxes/[name]/deep-sleep': { action: 'sandbox.deep_sleep', target: sandbox },
  'POST sandboxes/[name]/lock': { action: 'sandbox.lock', target: sandbox },
  'DELETE sandboxes/[name]/lock': { action: 'sandbox.unlock', target: sandbox },
  // The owner's page
  'POST sandboxes/[name]/lock-page': { action: 'sandbox.lock', target: sandbox, actor: 'handler' },
  'POST sandboxes/[name]/unlock-page': { action: 'sandbox.unlock', target: sandbox, actor: 'handler' },
  'PUT sandboxes/[name]/title': { action: 'sandbox.title', target: sandbox, detail: ['title'] },
  'PUT sandboxes/[name]/app-names': { action: 'sandbox.app_names.update', target: sandbox, detail: ['names'] },
  // ports: each port as name:port/type and who may open it (public, certificate, domain, owner, invited(n))
  'PUT sandboxes/[name]/ports': { action: 'sandbox.ports.update', target: sandbox, detail: ['ports'] },
  'POST sandboxes/[name]/app-ticket': { action: 'sandbox.app_ticket.create', target: sandbox, detail: ['app'] },
  'POST sandboxes/[name]/project-link': { action: 'sandbox.project_link.create', target: sandbox },
  'POST sandboxes/[name]/project-command': { action: 'sandbox.project_command.create', target: sandbox },
  'GET project-dir/[token]': { action: 'sandbox.project_dir.download', actor: 'handler', detail: ['token_id'] },
  'POST sandboxes/[name]/export': { action: 'sandbox.export', target: sandbox, detail: ['kind', 'docker', 'name', 'expires', 'token_id'] },
  'POST sandboxes/[name]/docker-keys': { action: 'sandbox.docker_keys.rotate', target: sandbox },
  'GET sandboxes/[name]/ssh-key': { action: 'sandbox.ssh_key.read', target: sandbox },
  'POST sandboxes/[name]/ssh-key': { action: 'sandbox.ssh_key.create', target: sandbox },
  // woke: this call started the sandbox
  'POST sandboxes/[name]/claude-code': { action: 'sandbox.claude_code.start', target: sandbox, detail: ['woke'] },
  'DELETE sandboxes/[name]/claude-login': { action: 'sandbox.claude_login.remove', target: sandbox },
  'POST sandboxes/[name]/mounts': { action: 'sandbox.mount.add', target: sandbox, detail: ['host', 'target', 'mode'] },
  'DELETE sandboxes/[name]/mounts': { action: 'sandbox.mount.remove', target: sandbox, detail: ['target', 'also'] },
  'DELETE sandboxes/[name]/registry/[app]/[digest]': { action: 'sandbox.registry.delete', target: sandbox, detail: ['repository', 'digest'] },
  'GET sandboxes/[name]/compose': { action: 'sandbox.compose.read', target: sandbox },
  'GET sandboxes/[name]/logs': { action: 'sandbox.logs.open', target: sandbox },
  'GET sandboxes/[name]/logs/stream': { action: 'sandbox.logs.stream', target: sandbox },

  // Files
  'GET sandboxes/[name]/files': { action: 'sandbox.files.list', target: sandbox, detail: ['path'] },
  'GET sandboxes/[name]/files/content': { action: 'sandbox.files.download', target: sandbox, detail: ['path'] },
  'GET sandboxes/[name]/files/text': { action: 'sandbox.files.read', target: sandbox, detail: ['path'] },
  'PUT sandboxes/[name]/files/content': { action: 'sandbox.files.write', target: sandbox, detail: ['path', 'size'] },
  'POST sandboxes/[name]/files/mkdir': { action: 'sandbox.files.mkdir', target: sandbox, detail: ['path'] },
  'DELETE sandboxes/[name]/files': { action: 'sandbox.files.delete', target: sandbox, detail: ['path'] },

  // Copies of a user's sandbox
  'POST sandboxes/[name]/copy-claim': { action: 'sandbox.copy.claim', target: sandbox, detail: ['via', 'reason', 'what'] },
  'POST sandboxes/[name]/copy-consent': { action: 'sandbox.copy.consent', target: sandbox, actor: 'handler', detail: ['decision'] },

  // Backups
  'POST sandboxes/[name]/backups': { action: 'backup.run', target: sandbox },
  'PUT sandboxes/[name]/backups': { action: 'backup.schedule', target: sandbox, detail: ['enabled', 'cron', 'time_zone'] },
  'POST sandboxes/[name]/backups/[id]/restore': { action: 'backup.restore', target: sandbox, detail: ['backup_id', 'how', 'as'] },
  'POST backups': { action: 'backup.request', actor: 'handler', detail: ['do', 'how', 'backup_id', 'refused'] },

  // Tokens, SSH keys, users
  'GET tokens': { action: 'token.list' },
  'POST tokens': { action: 'token.create', detail: ['name', 'expires', 'scope'] },
  'DELETE tokens/[id]': { action: 'token.revoke', target: { kind: 'token', param: 'id' }, detail: ['not_updated'] },
  'DELETE tokens/self': { action: 'token.revoke', detail: ['not_updated'] },
  'GET certificates': off('a list of client certificates: whose, for which device, until when; no certificate or key'),
  // The name of the device; the target names whose it is
  'GET certificates/required': off('whether the console asks for a client certificate'),
  'PUT certificates/required': { action: 'certificate.require', detail: ['required'] },
  'POST certificates': { action: 'certificate.create', detail: ['name', 'sandbox', 'program', 'expires_at'] },
  'GET certificates/invitations': off('a list of open invitations: whose, for which device, until when; never the link'),
  'POST certificates/invitations': { action: 'certificate.invite', detail: ['name', 'sandbox', 'program', 'expires_at'] },
  'DELETE certificates/invitations/[id]': { action: 'certificate.invite_cancel', target: { kind: 'certificate-invitation', param: 'id' }, detail: ['name'] },
  // The link's code is its only sign-in: the target names whose certificate it gave. A code that is not open gave nothing
  'POST invite': { action: 'certificate.create', actor: 'handler', detail: ['name', 'sandbox', 'program', 'expires_at', 'invitation'] },
  'POST invite/look': off('the page of an invitation link: whom it is for; the certificate is POST invite'),
  'DELETE certificates/[id]': { action: 'certificate.revoke', target: { kind: 'certificate', param: 'id' }, detail: ['name'] },
  'POST ssh-keys': { action: 'ssh_key.add', detail: ['name', 'type', 'fingerprint'] },
  'DELETE ssh-keys/[id]': { action: 'ssh_key.remove', target: { kind: 'ssh-key', param: 'id' }, detail: ['not_updated'] },
  'GET users': { action: 'user.list' },
  'GET names': { action: 'name.list' },
  // Its images are deleted, and anybody may take it
  'DELETE names/[name]': { action: 'name.free' },
  'POST users/sign-out-all': { action: 'session.end_all' },
  'DELETE users/[sub]': { action: 'user.remove', target: { kind: 'user', param: 'sub' } },

  // Approvals: a device code (/p9m:init, the desktop app) and a desktop session
  'POST device/code': { action: 'device.code.create', actor: 'anonymous', detail: ['sandbox', 'template', 'desktop'] },
  // new: the approval created the sandbox (as POST sandboxes would)
  'POST activate': { action: 'device.approve', actor: 'handler', detail: ['decision', 'desktop', 'new'] },
  'POST device/token': { action: 'device.token.redeem', actor: 'handler', detail: ['desktop', 'token_id'] },
  'POST desktop/sessions': { action: 'desktop.session.request' },
  'POST desktop/choose': { action: 'desktop.session.approve', actor: 'handler', detail: ['new'] },

  // The audit log itself: a read for the first page of a query only (paging through it is the same read)
  'GET audit': { action: 'audit.read', detail: ['filter'], only: (_status, url) => !url.searchParams.has('before') },
  'GET audit/export': { action: 'audit.export', detail: ['filter', 'format'] },
  'GET audit/verify': { action: 'audit.verify' },
  'GET sandboxes/[name]/audit': { action: 'sandbox.audit.read', target: sandbox, detail: ['filter'], only: (_status, url) => !url.searchParams.has('before') },
  'POST audit/events': off('writes the event it is given: a script of the admin\'s reports its work (channel script)'),

  // Outgoing traffic (the egress firewall); egress.blocked is written by the gateway's refusals (OTHER_ACTIONS)
  'GET sandboxes/[name]/egress': off("a sandbox's outgoing rules, what was refused and where it talked to: names and counts, no secret"),
  // entries: their count first, then the list (cut at 512 characters)
  'POST sandboxes/[name]/egress/entries': { action: 'egress.allow', target: sandbox, detail: ['entries', 'for'] },
  'DELETE sandboxes/[name]/egress/entries': { action: 'egress.remove', target: sandbox, detail: ['host'] },
  'POST sandboxes/[name]/egress/refuse': { action: 'egress.refuse', target: sandbox, detail: ['host'] },
  'DELETE sandboxes/[name]/egress/refuse': { action: 'egress.unrefuse', target: sandbox, detail: ['host'] },
  // Its {gateway} body (No gateway, set by an admin) is an act of its own: egress.gateway (OTHER_ACTIONS)
  'PATCH sandboxes/[name]/egress': { action: 'egress.mode', target: sandbox, detail: ['mode', 'base_list', 'private_open', 'gateway'] },
  // Only a new request (the handler skips the rest), at most 50 a day for a sandbox; reason: as the waiting list keeps
  // it (cleaned, at most 200 characters), never read as anything but text. Asks from inside are written by audit.ts
  'POST sandboxes/[name]/egress/requests': { action: 'egress.request', target: sandbox, detail: ['host', 'reason', 'by'] },
  // The users' keys: which there are, what for and for whom, never a secret
  'GET keys': off("the caller's keys: names, what for and since when; a secret is never in it"),
  'POST keys': { action: 'keys.add', detail: ['key', 'kind', 'sandboxes', 'address', 'repositories', 'write', 'new_secret'] },
  'PUT keys/[id]': { action: 'keys.change', target: { kind: 'key', param: 'id' }, detail: ['key', 'kind', 'sandboxes', 'address', 'repositories', 'write', 'new_secret'] },
  'DELETE keys/[id]': { action: 'keys.remove', target: { kind: 'key', param: 'id' }, detail: ['key'] },
  'GET sandboxes/[name]/keys': off('which keys a sandbox may use; a secret is never in it'),
  'PUT sandboxes/[name]/keys/[id]': { action: 'keys.use', target: sandbox, detail: ['key', 'use'] },
  'GET egress/settings': off("the admin's limits for outgoing traffic: lists of names and ranges, no secret"),
  // never: the admin's own list as it is now, its count first (a detail is cut at 512 characters); base: how many
  'PUT egress/settings': { action: 'egress.settings', detail: ['base', 'never', 'new_mode', 'owners_may_monitor'] },
  'GET egress/waiting': off("a poll: what waits for an admin's decision, names and counts, no secret"),
  // The owner's page (no web UI): the same acts as the panel's, by the owner's browser session (actor: the handler's)
  'GET sandboxes/[name]/egress-page': off("a page for the sandbox's owner: its outgoing rules, names and counts; what it changes is POST egress-page/…"),
  'POST sandboxes/[name]/egress-page/allow': { action: 'egress.allow', target: sandbox, detail: ['entries', 'for'], actor: 'handler' },
  'POST sandboxes/[name]/egress-page/remove': { action: 'egress.remove', target: sandbox, detail: ['host'], actor: 'handler' },
  'POST sandboxes/[name]/egress-page/refuse': { action: 'egress.refuse', target: sandbox, detail: ['host'], actor: 'handler' },
  'POST sandboxes/[name]/egress-page/unrefuse': { action: 'egress.unrefuse', target: sandbox, detail: ['host'], actor: 'handler' },
  'POST sandboxes/[name]/egress-page/mode': { action: 'egress.mode', target: sandbox, detail: ['mode', 'base_list'], actor: 'handler' },

  // The Hub
  'POST hub/feed-key': { action: 'hub.feed_key.create' },
}

/** The actions recorded outside this table: by the writer, sign-ins, terminals, the registry and background work. */
export const OTHER_ACTIONS: string[] = [
  'audit.recovered', 'audit.gap', 'audit.pruned', 'audit.forward_gap', 'audit.head', 'audit.limited',
  // The web could not fetch some of the executor's events (it restarted before they were fetched): services/executor/drain.ts
  'audit.executor_gap',
  'login.admin', 'login.oidc',
  'terminal.open', 'terminal.refused', 'terminal.close',
  'registry.login', 'registry.push_token', 'registry.push', 'registry.gc', 'registry.expired',
  'backup.taken', 'backup.restore.finished', 'backup.pruned',
  // A scheduled backup put off: the web did not stop its session probes in time, or does not follow the executor's events
  'backup.deferred',
  // What woke a sleeping sandbox: a web request, an SSH or TCP connection, the session watch
  'sandbox.wake',
  // A locked, sleeping sandbox that something started past Purgatorium was taken down again
  'sandbox.lock.enforced',
  // A sandbox's gateway refused a destination: the first time a day, at most 50 a day per sandbox
  'egress.blocked',
  // A push from a sandbox with the token its owner gave for it (services/keys/audit.ts)
  'keys.github.push',
  // An admin took a sandbox off its gateway or put it back: PATCH sandboxes/[name]/egress with {gateway} (setAuditAction)
  'egress.gateway',
  // Reported by the scripts through POST audit/events (backup.restore is also a route's: the same act)
  'server.restore.started', 'server.restore.finished', 'sandbox.copy.pack', 'sandbox.copy.unpack',
]

export function entryFor(route: string): ActionEntry | undefined {
  return Object.hasOwn(ACTIONS, route) ? ACTIONS[route] : undefined
}
