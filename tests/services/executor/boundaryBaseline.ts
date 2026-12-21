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
  'services/audit/index.ts -> services/audit/syslog.ts',
  'services/egress/migration.ts -> services/wake.ts',
  // The web's forgetting of a removed sandbox moved here from sandbox.ts (S3); out of the executor's reach with S4
  'services/executorEvents.ts -> services/egress/seen.ts',
  'services/executorEvents.ts -> services/tokens.ts',
  'services/imageMigration.ts -> services/wake.ts',
  'services/lockWatch.ts -> services/wake.ts',
  'services/sandbox.ts -> services/appLinks.ts',
  'services/sandboxCreate.ts -> services/tokens.ts',
  'services/sandboxCreate.ts -> services/ui/activatePage.ts',
  'services/sandboxKeys.ts -> services/tokens.ts',
  'services/sandboxView.ts -> services/appLinks.ts',
  'services/sleepSession.ts -> services/wake.ts',
]
