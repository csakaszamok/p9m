/**
 * What still goes past services/executor (boundary.test.ts): each line goes when its call does, and none may come.
 * When both lists are empty, the executor can be a process of its own.
 */
export const WEB_BASELINE: string[] = [
  'server.ts -> services/appsDomainMigration.ts',
  'server.ts -> services/backup/run.ts',
  'server.ts -> services/backup/scheduler.ts',
  'server.ts -> services/diskUsage.ts#startDiskSampler',
  'server.ts -> services/egress/migration.ts',
  'server.ts -> services/imageMigration.ts',
  'server.ts -> services/logMigration.ts',
  'server.ts -> services/mountMigration.ts',
  'server.ts -> services/networkMigration.ts',
  'server.ts -> services/pathMigration.ts',
  'server.ts -> services/registryGc.ts',
  'server.ts -> services/socketMounts.ts',
  'server.ts -> services/uploadTimeoutMigration.ts',
  'server.ts -> services/usageSampler.ts',
  'services/backup/state.ts -> services/sandboxFs.ts#writeSandboxFileAtomic',
  'services/diskUsage.ts -> services/dockerClient.ts',
  'services/diskUsage.ts -> services/executor/busy.ts',
  'services/hold.ts -> services/sandboxFs.ts#writeSandboxFileAtomic',
  'services/leftoverDind.ts -> services/networkMigration.ts',
  'services/lock.ts -> services/sandboxFs.ts#writeSandboxFileAtomic',
  'services/summary.ts -> services/diskUsage.ts#*',
  'services/summary.ts -> services/resourceSettings.ts#*',
  'services/wake.ts -> services/executor/busy.ts',
]

/** The web-only modules an operation's code still reaches: seen only once the operation is wired, so a task may add to it */
export const EXECUTOR_BASELINE: string[] = [
  'services/allowlist.ts -> services/hub/config.ts',
  'services/audit/index.ts -> services/audit/syslog.ts',
  'services/egress/migration.ts -> services/wake.ts',
  'services/imageMigration.ts -> services/wake.ts',
  'services/lockWatch.ts -> services/wake.ts',
  'services/sandbox.ts -> services/appLinks.ts',
  'services/sandbox.ts -> services/egress/seen.ts',
  'services/sandbox.ts -> services/tokens.ts',
  'services/sandboxCreate.ts -> services/tokens.ts',
  'services/sandboxCreate.ts -> services/ui/activatePage.ts',
  'services/sandboxKeys.ts -> services/tokens.ts',
  'services/sandboxView.ts -> services/appLinks.ts',
  'services/sleepSession.ts -> services/wake.ts',
  'services/uiHost.ts -> services/hub/config.ts',
]
