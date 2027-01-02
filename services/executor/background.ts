import { recoverBackups } from '../backup/run'
import { leaveBackupsOff, startBackupScheduler } from '../backup/scheduler'
import { gvisorServiceOn, KVM_UNCHECKED, runtimeAllowed } from '../allowedRuntimes'
import { dockerRulesWarning, gvisorHint, leftoverDindWarning, refusedMountWarnings } from '../dockerWarnings'
import { dropLeftMeasurements, startDiskSampler } from '../diskSampler'
import { migrateEgress, sayNotLookedAt, sayStillOld } from '../egress/migration'
import { holdOf } from '../hold'
import { hostInfo } from '../hostInfo'
import { mountsOf } from '../hostMounts'
import { migrateSandboxImage, reconcileSleepPrune } from '../imageMigration'
import { leftoverDindSandboxes } from '../leftoverDind'
import { migrateLogLimits } from '../logMigration'
import { secondPass } from '../migrationRound'
import { migrateIsolatedNetwork } from '../networkMigration'
import { leaveOldFolder, migrateSubpaths, roundAhead } from '../subpathMigration'
import { migrateAppsDomain } from '../appsDomainMigration'
import { startRegistryGc } from '../registryGc'
import { startRsaStock } from './rsaStock'
import { dropLeftBoosts } from './startBoost'
import { looseSources, sayLooseSources } from './engine'
import { directSocketWarning, ownSocketWarning, projectContainers } from '../socketMounts'
import { migrateVhostTimeout } from '../uploadTimeoutMigration'
import { startUsageSampler } from '../usageSampler'
import { recordVersion } from '../versionStep'
import { listSandboxDirs } from '../sandboxPaths'
import { systemCaller } from './index'
import { startArchiveKeep } from './archives'
import { startImagesKeep } from './imagesKeep'
import { migrateHostRoots, sayRefusedRoots } from './hostRoots'
import { copiedFolderWarnings } from './copiedFolders'
import { notMadeAgainWarnings } from './notMadeAgain'
import { noRoundBeside } from './otherInstall'
import { ownFolders } from './ownFolders'
import { noFolders, startRefused } from './refusedStarts'
import { waitForGvisor } from './gvisorReady'
import { removeLeftHolders } from './holders'
import { resumeAfterStart } from './pause'
import { startOldContainers } from './oldContainers'
import { goOnWithStacks } from './starterStack'
import { startPool } from './pool/keep'
import { cleanHalfMade, cleanUnusedBases, dropOldSystems, ensureHolders } from './systemBase'

/** The migrations, in this order: each one's failure is logged, and the next goes on. Then the version is recorded, and
 * what Docker had refused to start is started */
async function migrate(backups: () => void, resume: () => void): Promise<unknown> {
  const failed: string[] = []
  const failure = (what: string, work = 'migration') => (err: unknown) => { failed.push(what); console.error(`[${what}] ${work} failed:`, err) }
  const later = () => migrateAppsDomain().catch(failure('apps-domain'))
    .then(() => migrateIsolatedNetwork()).catch(failure('network'))
    // Behind their egress gateway (or off it: EGRESS_FIREWALL=off), their image moved with it where the gateway needs a
    // newer one: on the networks the migrations before give them, before the image migration
    .then(() => migrateEgress()).catch(failure('egress'))
    .then(() => migrateSandboxImage()).catch(failure('image'))
    // SLEEP_PRUNE changed in .env since: the sandboxes the image migration did not just move get it
    .then(() => reconcileSleepPrune()).catch(failure('sleep-prune', 'reconcile'))
    .then(() => migrateLogLimits()).catch(failure('logs'))
    .then(() => migrateVhostTimeout()).catch(failure('timeout'))
  // The roots of their host folders first: whoever makes a container anew looks whether each is there. Then an install
  // folder that was moved, and every sandbox from before 0.26 made anew: docker-filter takes no path of the host, so what
  // follows could make no container of one that is not. Then the rest, those made under another
  // apps domain (APPS_DOMAIN) first
  return sayRefusedRoots().catch(failure('host-roots', 'the look at HOST_MOUNT_ROOTS'))
    .then(() => migrateHostRoots()).catch(failure('host-roots'))
    .then(() => leaveOldFolder()).catch(failure('paths'))
    // It may take an hour with many sandboxes, and no backup waits for that: a held one is come back to at its end. The
    // containers that hold the volume of a moved install folder are gone by now, so a backup's cannot keep it
    .then(() => migrateSubpaths(backups)).catch(failure('subpaths'))
    .then(later)
    // Backups run beside them by now
    .then(() => secondPass(later))
    .then(async () => sayStillOld(await looseSources())).catch(err => { failure('egress', 'the look for older gateways')(err); sayNotLookedAt('it failed, see the line above') })
    // Last: until then this start is not through, and the next minor version is not to follow it yet
    .then(() => {
      recordVersion()
      // It counts as run all the same: one sandbox that never migrates would else keep the server from every upgrade.
      // Always said: most migrations name a sandbox they could not move in the log, and go on
      const rest = 'What failed is tried again at the next start: see that it goes through before you upgrade to the next minor version'
      if (failed.length) console.error(`[version] WARNING: this version is recorded as run here, although not every migration went through (${[...new Set(failed)].join(', ')}, above). ${rest}`)
      else console.log(`[version] this version is recorded as run here, also if a line above says that a sandbox's migration failed. ${rest}`)
    }).catch(err => console.error('[version] data/executor/version.json could not be written, so the next upgrade may be refused:', err))
    .then(() => startRefused()).catch(err => console.error('[start] the sandboxes Docker refused to start could not be looked for:', err))
    // Those a stop of the whole server put to sleep: no migration meets them half awake. Not waited for either
    .then(resume)
    // Not waited for: a sandbox made for it takes a while, and backups wait for this
    .then(() => { void startPool().catch(err => console.error('[pool] could not be started:', err)) })
    .then(() => { void goOnWithStacks().catch(err => console.error('[create] starter stacks that were on their way could not be looked for:', err)) })
    // Nor for these: what is left of the older containers, after every migration that makes some anew itself
    .then(() => startOldContainers())
}

/** Says once which runtime new sandboxes get, why not qemu where it could be, and where it is not gVisor how to get it. */
function sayRuntime(): void {
  const atStart = systemCaller('web-start')
  const desktopWindows = async () => (await hostInfo(atStart, ['desktopWindows'])).desktopWindows
  const kvmProblem = async () => (await hostInfo(atStart, ['kvm'])).kvm
  const desktop = async () => (await hostInfo(atStart, ['os'])).os.OperatingSystem === 'Docker Desktop'
  void hostInfo(atStart, ['defaultRuntime']).then(async ({ defaultRuntime: rt }) => {
    const auto = !process.env.DEFAULT_RUNTIME || process.env.DEFAULT_RUNTIME === 'auto'
    if (auto && rt !== 'gvisor' && await desktopWindows()) {
      // There gVisor is the default, where p9m-gvisor is in use and ALLOWED_RUNTIMES lets it be
      const allowed = runtimeAllowed('gvisor')
      if (!gvisorServiceOn()) console.log(`[runtime] gVisor (needs no KVM) is not set up in this Docker Desktop: add docker-compose.desktop.yml to COMPOSE_FILE in .env${allowed ? '' : ', and gvisor to ALLOWED_RUNTIMES'} (see Install)`)
      else if (!allowed) console.warn('[runtime] p9m-gvisor is in use here, but ALLOWED_RUNTIMES leaves gvisor out: add gvisor to ALLOWED_RUNTIMES (the default on Docker Desktop, it needs no KVM)')
    }
    if (auto && rt === 'gvisor' && await desktop()) console.log('[runtime] new sandboxes run on gvisor (auto): Docker Desktop')
    else if (auto && rt === 'qemu') console.log('[runtime] new sandboxes run on qemu (auto): Docker Desktop for Windows with KVM')
    else if (auto && await desktopWindows() && runtimeAllowed('qemu') && await kvmProblem()) {
      const kvm = (await kvmProblem()) ?? ''
      console.warn(kvm.startsWith(KVM_UNCHECKED)
        ? `[runtime] qemu (a VM per sandbox) is not used yet on this Docker Desktop: ${kvm}; new sandboxes run on ${rt} until a check succeeds.`
        : `[runtime] qemu (a VM per sandbox) is not used on this Docker Desktop: KVM is not available to containers (${kvm}); new sandboxes run on ${rt}. Needs WSL 2 and nested virtualization.`)
    }
    // Docker Desktop for Windows with working KVM, but an ALLOWED_RUNTIMES (e.g. an upgraded .env) without qemu: sysbox and Kata do not run here
    else if (auto && await desktopWindows() && !runtimeAllowed('qemu') && !(await kvmProblem())) { console.warn(`[runtime] KVM works here: add qemu to ALLOWED_RUNTIMES (a VM per sandbox); new sandboxes run on ${rt}`); return }
    else console.log(`[runtime] new sandboxes run on ${rt}${auto ? ' (auto)' : ''}`)
    const hint = rt === 'gvisor' ? null : gvisorHint(process.env, { defaultRuntime: rt, desktop: await desktop(), runtimes: (await hostInfo(atStart, ['runtimes'])).runtimes })
    if (hint) console.warn(`[runtime] ${hint}`)
    if (!runtimeAllowed(rt)) console.warn(`[runtime] the default runtime ${rt} is not in ALLOWED_RUNTIMES: a create without a runtime is refused; set DEFAULT_RUNTIME to an allowed one`)
    const { runtimeMissing: missing } = await hostInfo(atStart, ['runtimeMissing'], rt)
    if (missing) console.warn(`[runtime] new sandboxes cannot be created: ${missing}`)
    // Docker may not say yet what host it is: a line in the log must not end the executor
  }).catch(err => console.warn(`[runtime] the runtime of new sandboxes could not be checked yet: ${err instanceof Error ? err.message : err}`))
}

/**
 * What the executor does by itself from its start on, once: the samplers, the registry's clean-up, the start-up lines
 * about Docker, and the migrations, which wait for the egress firewall (egressReady: the web's answer about it) and, on
 * Docker Desktop, for gVisor. Around them sandboxes an earlier Purgatorium had stopped for a backup are let go, and
 * started again once migrated; only then new backups, since until then one could be taken for such a one.
 */
export function startExecutorBackground(o: { egressReady: Promise<unknown> }): void {
  const resume = resumeAfterStart()
  roundAhead()
  startUsageSampler(10_000)
  startDiskSampler()
  startRsaStock()
  void dropLeftBoosts()
  // A docker-compose.yml from before docker-filter: Traefik (on the internet) and Sablier, or Purgatorium itself, still
  // hold the Docker socket
  void projectContainers().then(containers => { for (const warning of [directSocketWarning(containers), ownSocketWarning(containers)]) if (warning) console.warn(warning) })
  // The filter is told to let everything through
  { const rules = dockerRulesWarning(process.env); if (rules) console.warn(rules) }
  // Sandboxes with a host folder from before it was refused
  const mounted = listSandboxDirs().map(({ name, dir }) => ({ name, mounts: mountsOf(name, `${dir}/docker-compose.yml`) })).filter(s => s.mounts.length)
  if (mounted.length) void ownFolders().then(own => { for (const w of refusedMountWarnings(mounted, own)) console.warn(w) }).catch(err => console.error('[mounts] the host folders could not be checked:', err instanceof Error ? err.message : err))
  // Sandboxes made with the removed dind runtime keep running, privileged: name them
  { const left = leftoverDindWarning(leftoverDindSandboxes()); if (left) console.warn(left) }
  // Those whose name or address is refused now
  for (const w of notMadeAgainWarnings(listSandboxDirs().map(s => s.name))) console.warn(w)
  for (const w of copiedFolderWarnings()) console.warn(w)
  // On Docker Desktop p9m-gvisor registers gVisor a little later: what is said of it waits for that, as the migrations
  // do. At once on any other host
  const gvisor = waitForGvisor()
  void gvisor.then(() => sayRuntime())
  void sayLooseSources()
  startRegistryGc()
  void noFolders().then(async why => {
    // Before the backups too, and the recovery of those cut short: both stop and start containers by a sandbox's name,
    // which are the original's when this is a copy of an install that runs. Nor is the version recorded: this start is
    // not through
    const stop = why ?? await noRoundBeside()
    if (stop) {
      // Their recovery is part of what is not done
      const held = listSandboxDirs().filter(s => holdOf(s.name)?.reason === 'backup').map(s => s.name)
      console.error(`[start] ${stop}${held.length ? `. These stay stopped meanwhile, as a backup that was cut short left them: ${held.join(', ')}` : ''}`)
      leaveBackupsOff()
      sayNotLookedAt(stop)
      resume.never(stop)
      return
    }
    // Before the migrations, which remove volumes too
    await dropLeftMeasurements(listSandboxDirs().map(s => s.name)).catch(err => console.error('[disk] measurements left behind were not looked for:', err instanceof Error ? err.message : err))
    // Bases of sysbox-vm system folders that no sandbox uses since an earlier Purgatorium (each removal cleans up too)
    // A holder left behind keeps its base, so those go first. Then those in use are made where they are missing
    void cleanHalfMade().then(() => removeLeftHolders()).then(() => cleanUnusedBases()).catch(err => console.error('[base] clean-up failed:', err instanceof Error ? err.message : err)).then(() => ensureHolders()).then(() => dropOldSystems())
    // Before the backups and the migrations too: none of them is to meet a sandbox on its way down
    await resume.settle()
    startArchiveKeep()
    startImagesKeep()
    // recoverBackups has let go of what an earlier Purgatorium held before it migrates
    let begun = false
    await recoverBackups(() => o.egressReady.then(() => gvisor).then(() => { begun = true; return migrate(startBackupScheduler, resume.go) })).catch(err => {
      console.error('[backup] recovery failed:', err)
      if (begun) return
      sayNotLookedAt('no migration ran: the recovery of backups before them failed, see the line above')
      resume.go() // none comes any more either
    })
    startBackupScheduler()
  })
}
