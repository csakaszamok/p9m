/**
 * What still goes past services/executor (boundary.test.ts): each line goes when its call does, and none may come.
 * Stage 0 ends with these: each is something the web must do for the executor once it has no network (a Sablier
 * session after a start, app links, tokens and seen addresses at a delete, the create flags, a restore as new through
 * the web's create, audit events to the web's log and syslog). Stage 1 begins by removing them; the executor runs as a
 * process of its own only when both lists are empty.
 */
export const WEB_BASELINE: string[] = [
]

/** The web-only modules the executor's code still reaches. Every operation is wired: this one may only get shorter too */
export const EXECUTOR_BASELINE: string[] = [
]

/** What still goes past services/login/index.ts: gone when every module asks the login service instead */
export const LOGIN_BASELINE: string[] = [
  'routes/activate/GET.ts -> services/session.ts',
  'routes/auth/callback/GET.ts -> services/loginGuard.ts',
  'routes/auth/callback/GET.ts -> services/oidc.ts',
  'routes/auth/callback/GET.ts -> services/session.ts',
  'routes/auth/oidc/GET.ts -> services/oidc.ts',
  'routes/auth/oidc/GET.ts -> services/session.ts',
  'routes/desktop/choose/GET.ts -> services/session.ts',
  'routes/desktop/choose/POST.ts -> services/tokens.ts',
  'routes/desktop/sessions/POST.ts -> services/sshKeys.ts',
  'routes/device/token/POST.ts -> services/sshKeys.ts',
  'routes/device/token/POST.ts -> services/tokens.ts',
  'routes/login/GET.ts -> services/loginGuard.ts',
  'routes/login/GET.ts -> services/oidc.ts',
  'routes/login/POST.ts -> services/loginGuard.ts',
  'routes/login/POST.ts -> services/session.ts',
  'routes/logout/POST.ts -> services/session.ts',
  'routes/me/GET.ts -> services/session.ts',
  'routes/me/active/GET.ts -> services/session.ts',
  'routes/me/active/POST.ts -> services/session.ts',
  'routes/project-dir/[token]/GET.ts -> services/tokens.ts',
  'routes/sandboxes/[name]/copy-consent/GET.ts -> services/session.ts',
  'routes/sandboxes/[name]/egress-page/GET.ts -> services/session.ts',
  'routes/sandboxes/[name]/export/POST.ts -> services/tokens.ts',
  'routes/sandboxes/[name]/lock-page/GET.ts -> services/session.ts',
  'routes/sandboxes/[name]/terminal/GET.ts -> services/session.ts',
  'routes/ssh-keys/GET.ts -> services/sshKeys.ts',
  'routes/ssh-keys/POST.ts -> services/sshKeys.ts',
  'routes/ssh-keys/[id]/DELETE.ts -> services/sshKeys.ts',
  'routes/tokens/GET.ts -> services/tokens.ts',
  'routes/tokens/POST.ts -> services/tokens.ts',
  'routes/tokens/[id]/DELETE.ts -> services/tokens.ts',
  'routes/users/GET.ts -> services/tokens.ts',
  'routes/v2/auth/GET.ts -> services/tokens.ts',
  'routes/wake/GET.ts -> services/session.ts',
  'server.ts -> services/loginGuard.ts',
  'server.ts -> services/session.ts',
  'services/appAccess/signouts.ts -> services/session.ts',
  'services/appAccess/start.ts -> services/session.ts',
  'services/appAccess/ticketRoute.ts -> services/session.ts',
  'services/backup/serverRestore.ts -> services/sshKeys.ts',
  'services/claudeCode.ts -> services/sshKeys.ts',
  'services/configWarnings.ts -> services/loginGuard.ts',
  'services/executor/claudeCode.ts -> services/sshKeys.ts',
  'services/executor/sshKeys.ts -> services/sshKeys.ts',
  'services/executorEvents.ts -> services/tokens.ts',
  'services/hub/appStart.ts -> services/session.ts',
  'services/hub/router.ts -> services/loginGuard.ts',
  'services/hub/router.ts -> services/oidc.ts',
  'services/hub/router.ts -> services/session.ts',
  'services/hub/session.ts -> services/session.ts',
  'services/principal.ts -> services/login/adminSecret.ts',
  'services/principal.ts -> services/session.ts',
  'services/principal.ts -> services/tokens.ts',
  'services/sandboxCreate.ts -> services/sshKeys.ts',
  'services/sandboxCreate.ts -> services/tokens.ts',
  'services/sandboxKeys.ts -> services/sshKeys.ts',
  'services/sandboxKeys.ts -> services/tokens.ts',
  'services/sandboxSsh.ts -> services/sshKeys.ts',
  'services/terminalServer.ts -> services/loginGuard.ts',
  'services/ui/backupsPage.ts -> services/session.ts',
  'services/ui/headlessPage.ts -> services/session.ts',
  'services/ui/layout.ts -> services/session.ts',
]
