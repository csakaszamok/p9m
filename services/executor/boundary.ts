/**
 * Which side each module belongs to, once the executor is a process of its own: data for the import test
 * (tests/services/executor/boundary.test.ts). Paths from the repository's root; * is anything but a slash, ** anything.
 */

/** Reached only through services/executor: Docker, compose, and what writes a sandbox's folder or the backups */
export const EXECUTOR_ONLY = [
  'services/docker.ts', 'services/dockerClient.ts', 'services/ttyShell.ts', 'services/diskFree.ts', 'services/defaultRuntime.ts', 'services/qemuHost.ts', 'services/compose.ts', 'services/project.ts', 'services/cgroupUsage.ts', 'services/usageSampler.ts', 'services/hostLoad.ts',
  'services/registryGc.ts', 'services/kataVersion.ts', 'services/sysboxVersion.ts', 'services/gvisorVersion.ts', 'services/healthcheckCompat.ts',
  'services/sandboxSubnet.ts', 'services/removing.ts', 'services/sleepPrune.ts', 'services/startClaim.ts', 'services/socketMounts.ts', 'services/*Migration.ts',
  'services/egress/migration.ts', 'services/egress/beforeStart.ts', 'services/egress/renew.ts', 'services/egress/moveNote.ts', 'services/egress/gatewayImage.ts', 'services/egress/noImage.ts', 'services/egress/dropped.ts',
  'services/backup/restic.ts', 'services/backup/run.ts', 'services/backup/restore.ts', 'services/backup/serverRestore.ts',
  'services/backup/scheduler.ts', 'services/backup/upkeep.ts', 'services/backup/requests.ts', 'services/backup/claim.ts',
  'services/holdWrite.ts', 'services/lockWrite.ts', 'services/titleWrite.ts', 'services/backup/stateWrite.ts', 'services/diskSampler.ts', 'services/hardDisk.ts',
  // The sandboxes' registry passwords: the executor checks them, and signs (executor/registryToken.ts)
  'services/registryPasswords.ts', 'services/passwordHash.ts',
]

/** Modules both sides use: what the web may import of each (it reads); the rest changes something, or is of what the web may not read */
export const MIXED_READS: Record<string, string[]> = {
  'services/appNames.ts': ['parseGrant', 'grantCovers', 'grantProblem', 'validateGrants', 'nameTakenByGrant', 'readGrantsFrom', 'readGrants',
    'allGrants', 'shortHostTarget', 'alsoHosts', 'grantContextFor', 'grantContextOf', 'inactiveGrants', 'allActiveGrants', 'activeGrants'],
  'services/declaredPorts.ts': ['validatePorts', 'readPorts', 'portsOfText', 'frpcInclude', 'declaredContainers', 'LABELS_SANDBOX'],
  'services/diskUsage.ts': ['diskDefault', 'diskPaths', 'diskLimitOf', 'withDiskLimit'],
  'services/egress/state.ts': ['stateOf', 'cachedState', 'parseState', 'forCopy', 'EGRESS_FILE', 'MOVE_FILE'],
  'services/hold.ts': ['holdOf', 'holdIn', 'resumingOf', 'resumingIn', 'HeldError', 'HOLD_FILE', 'NOTHING_HELD'],
  'services/hostMounts.ts': ['cleanPath', 'parseHostMountRoots', 'WHOLE_ROOT', 'hostMountRoots', 'underRoot', 'readMounts', 'ownTargets', 'validateMount', 'validateMounts', 'mountsOff', 'MOUNTS_MAX', 'hostMountOf', 'isRootMount',
    'mountsOf', 'MountError', 'SYSTEM_DIRS', 'MOUNTS_LABEL'],
  'services/lock.ts': ['lockOf', 'lockIn', 'lockView', 'lockedNames', 'LockedError', 'LOCK_FILE'],
  'services/resourceSettings.ts': ['runtimeOf', 'limitsOf'],
  'services/sandboxFs.ts': ['readSandboxFile', 'readSandboxFileIfAny'],
  // Not keyFile: the generated SSH key is read by the executor only
  'services/sandboxSsh.ts': ['sandboxHasSsh', 'sandboxOwner', 'whichSandbox', 'sshKeyCount', 'sshHostKeys', 'hasGeneratedKey'],
  'services/sleepSettings.ts': ['normalizeIdleTimeout', 'normalizeDeepSleepAfter', 'sleepLimitError', 'cappedSleepDefault', 'sessionDurationOf',
    'composePathOf', 'readSleepSettings', 'withSleepSettings', 'validateSleepSettings', 'sleepSettingsOf', 'composeDeepSleepAfter'],
}

/** Never in the executor: what needs a network, or the web's own secrets */
export const WEB_ONLY = [
  'services/appLinks.ts', 'services/appProbe.ts', 'services/repoInfo.ts', 'services/registryScans.ts',
  'services/portainerToken.ts', 'services/tokens.ts', 'services/session.ts', 'services/oidc.ts', 'services/principal.ts',
  'services/tcpGateway.ts', 'services/tcpRoutes.ts', 'services/gateway/**', 'services/clientAddress.ts', 'services/loginGuard.ts', 'services/terminalServer.ts', 'services/wake.ts', 'services/innerCarrier.ts',
  'services/egress/dns.ts', 'services/egress/server.ts', 'services/egress/seen.ts', 'services/metrics/**', 'services/audit/syslog.ts', 'services/audit/forward.ts', 'services/ui/**',
  // The Hub but its settings (hub/config.ts reads only the environment)
  'services/hub/appStart.ts', 'services/hub/apps.ts', 'services/hub/feed.ts', 'services/hub/feedKey.ts', 'services/hub/images.ts', 'services/hub/list.ts', 'services/hub/names.ts', 'services/hub/page.ts', 'services/hub/router.ts', 'services/hub/session.ts', 'services/hub/votes.ts',
]

/** The login service's own: who a credential is and what makes one. The web asks it over its socket (services/login/index.ts) */
export const LOGIN_ONLY = [
  'services/tokens.ts', 'services/sshKeys.ts', 'services/session.ts', 'services/oidc.ts', 'services/loginGuard.ts', 'services/adminLogin.ts',
  'services/login/adminSecret.ts', 'services/login/certificates.ts', 'services/login/config.ts', 'services/login/core.ts', 'services/login/data.ts', 'services/login/files.ts', 'services/login/sessions.ts', 'services/login/grants.ts', 'services/login/server.ts', 'services/login/main.ts', 'services/login/moveData.ts', 'services/login/run.ts',
]

/** What the web may import of services/executor */
export const DOORS = ['services/executor/index.ts', 'services/executor/ops.ts', 'services/executor/types.ts',
  // The class of a refusal alone: the web refuses a caller without a proof as the executor would (login/context.ts)
  'services/executor/errors.ts',
  // The web's own side: an old docker-compose.yml stops it, and the executor's audit events come into its log
  'services/executor/required.ts', 'services/executor/drain.ts',
  // Its refusal and its waiting are the login service's too (login/select.ts, login/index.ts): paths and numbers, no work
  'services/executor/select.ts',
  // Whether a value has a form: p9m-gateway's calls are checked with it too (gateway/wire.ts)
  'services/executor/schema.ts']

/**
 * The reader's own (p9m-inner): what a sandbox's Docker says is read there and nowhere else. INNER_SHARED: what the
 * others may import of it, the words the executor and it have in common, and for the web the two upgrades it opens there
 */
export const INNER_ONLY = ['services/inner/**']
export const INNER_SHARED = { executor: ['services/inner/carry.ts', 'services/inner/wire.ts'], web: ['services/inner/open.ts'] }

/** The packages the executor may use besides Node's own */
export const EXECUTOR_PACKAGES = ['js-yaml', 'node-forge', 'dockerode', 'croner', 'bcryptjs']

/** Packages that reach Docker or the host, and the web's modules that may use them (reading the audit log) */
export const WEB_PACKAGES: Record<string, string[]> = {
  // Nobody's: what a sandbox's Docker says is asked of the executor (inner.*)
  dockerode: [],
  child_process: ['services/audit/verify.ts'],
}
