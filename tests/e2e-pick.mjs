// Which end-to-end runs a change needs (.github/workflows/pr-e2e.yml): the changed files, one a line on stdin; on
// stdout one "gvisor.yml <script>" a line, nothing for a change that needs none, and "gvisor.yml" alone for its whole round,
// when a change needs many. On gVisor only, the default runtime.
// The other runtimes' workflows (sysbox.yml, kata.yml, qemu.yml, and full-e2e.yml, which starts all four) run by hand
// only, and with the e2e label.
import { pathToFileURL } from 'node:url'

/** Cannot change how a sandbox runs: documentation, the web UI's pages, unit tests, what only the repository uses */
const NONE = [/^docs\//, /\.md$/, /^mkdocs\.yml$/, /^ui\//, /^services\/ui\//, /^tests\/.*\.test\.ts$/, /^plugins\//, /^sablier-themes\//,
  /^error-pages\//, /^\.github\/(?!workflows\/gvisor\.yml$|actions\/(?!release-|kata-stack\/))/, /^\.(git|docker)ignore$/, /^\.gitattributes$/, /^(LICENSE|NOTICE|glama\.json|server\.json|vitest\.config\.ts|tsconfig\.json)$/,
  /^tests\/e2e-pick\.(mjs|d\.mts)$/,
  // The other runtimes' own files, which a server with gVisor does not run. Their code under services/ it loads too:
  // that gets egress.sh, as the rest
  /^runtimes\/(sysbox(-vm)?|kata|qemu)\.yaml$/, /^scripts\/install-kata\.sh$/, /^tests\/kata-known-issues\.txt$/,
  // The scripts that gvisor.yml does not have
  /^tests\/(egress-load|install-kata|kata-(soak|durability)|sysbox-upgrade|vm-runtime)\.sh$/,
  // p9m sbx . on such an install: local-install.yml
  /^tests\/(local-)?sbx\.sh$/,
  // The releases' own: tried by release.yml's dry run
  /^(scripts|tests)\/sign-release\.sh$/, /^scripts\/release-state\.sh$/, /^tests\/release-install\.sh$/,
  // The install on one's own computer, and the p9m command: local-install.yml and CI try them
  /^install\.(sh|ps1)$/, /^tests\/(launcher\.(sh|ps1)|fake-docker\/docker(\.cmd)?|local-install\.sh)$/,
  // The server's preparation for disk quotas, before Purgatorium runs: disk-quota.yml tries it in a VM
  /^(scripts|tests)\/enable-disk-quota(-vm)?\.sh$/,
  // The service that sets the limits, and a sandbox on such a disk: disk-quota-service.yml
  /^tests\/disk-quota(-service\.sh|\.sh|\.c)$/,
  // The link between two servers, without a sandbox: link.yml
  /^link\/|^tests\/link\.sh$/,
  // Measurements, by hand: of sysbox alone (sysbox.yml), and of a sandbox inside (each runtime's workflow)
  /^(scripts|tests)\/(sysbox|sandbox)-bench\.sh$/]

/** Files with a script of their own, run besides egress.sh */
export const OWN = [
  // restoreAsNew, followUp: the web's steps of a restore as new. seccomp: the profile that a backup's container gets
  [/^services\/backup\/|^services\/(restoreAsNew|executor\/followUp)\.ts$|^seccomp\//, 'backup.sh'],
  // That profile on the kernel, with the images of the containers that get it
  [/^seccomp\/|^services\/(backup\/restic|dockerFilter\/images)\.ts$/, 'seccomp.sh'],
  // restore-backups.mjs makes the sandboxes through it
  [/^scripts\/(web-call|restore-backups)\.mjs$/, 'backup.sh'],
  // A copy goes through the scripts' socket, each step with a proof of its own
  [/^services\/scriptSocket\.ts$|^services\/login\/(context|server)\.ts$|^scripts\/(web-call|clone-sandbox)\.mjs$/, 'clone-sandbox.sh'],
  [/^services\/audit\//, 'audit.sh'],
  // GET /metrics: what it says of a real sandbox, which a scrape neither wakes nor keeps awake
  [/^services\/metrics\//, 'metrics.sh'],
  // The ready sandboxes: made for nobody, then given
  [/^services\/executor\/pool\/|^services\/poolSetting\.ts$/, 'pool.sh'],
  // A stop of the whole server, and its start: the sandboxes it put to sleep run again
  [/^services\/executor\/pause\w*\.ts$|^services\/startClaim\.ts$|^scripts\/pause\.mjs$|^routes\/(pause|resume)\//, 'pause.sh'],
  [/^services\/dockerFilter\/|^runtimes\/gvisor\.yaml$/, 'docker-filter.sh'],
  // How a new sandbox on the default runtime is made: its limits, its mounts, a sleep
  [/^runtimes\/gvisor\.yaml$/, 'new-sandbox.sh'],
  [/^services\/lock\w*\.ts$/, 'lock.sh'],
  // The public ports in every address p9m gives
  [/^services\/publicPorts\.ts$|^docker-compose\.yml$/, 'ports.sh'],
  [/^services\/imageMigration\.ts$/, 'image-migration.sh'],
  // The containers beside a sandbox, made anew from an earlier release's file
  [/^services\/(besideUsers|compose|dockerFilter\/sandboxShape)\.ts$|^services\/egress\/(renew|migration|moveNote|beforeStart|image)\.ts$|^images\/egress\/VERSION$/, 'beside-upgrade.sh'],
  [/^(images|templates)\/claude-code/, 'claude-code-container.sh'],
  [/^templates\/(portainer|tcp-demo)\//, 'templates.sh'],
  // The sandboxes' TCP and SSH addresses, which that script goes through
  [/^services\/gateway\/|^services\/tcp(Gateway|Routes)\.ts$/, 'templates.sh'],
  // An old docker-compose.yml (no p9m-executor, or no p9m-login) is refused, and so is another version's data
  [/^services\/versionStep\.ts$|^services\/executor\/(select|index|required|requiredVersion)\.ts$|^services\/login\/(select|required\w*)\.ts$|^services\/dockerFilter\/(listeners\.ts|check\.cjs)$|^check-host\.sh$/, 'old-compose.sh'],
  // The web without root: its files' owners, and the certificate it serves
  [/^services\/(web(User|Data|DataRun)|tlsConfig|tcpCert)\.ts$|^docker-compose\.yml$/, 'web-user.sh'],
  // What a sandbox's containers mount, who makes those volumes, and what a refused start says and does
  [/^services\/dockerFilter\/(subpaths|ownVolumes|systemVolumes|p9mRules)\.ts$|^services\/(mountRefusal|composeFiles)\.ts$|^services\/executor\/(refusedStarts|holders)\.ts$|^runtimes\/gvisor\.yaml$/, 'executor-host.sh'],
  // Who is asking: every way in, and a break-in without a proof. The modules beside login/ are only its own
  [/^services\/login\/|^services\/(principal|cookies|tokens|sshKeys|session|oidc|loginGuard|executor\/proof)\.ts$|^docker-compose\.yml$|^tests\/compose\/oidc-provider\./, 'login.sh'],
  [/^services\/login\/|^services\/(principal|cookies|tokens|sshKeys|session|oidc|loginGuard|executor\/proof)\.ts$/, 'break-in.sh'],
  // The client certificates of the console, the apps and the Hub: who one is, what Traefik asks for and passes on, the way back in
  [/^services\/login\/|^services\/(callingSandbox|certificateRequest|clientAddress|consoleTls|terminalServer|signIn|wake)\.ts$|^services\/(appAccess|hub)\/|^routes\/(certificates|invite|login|wake|auth\/app|v2\/auth)\/|^scripts\/certificates\.mjs$|^docker-compose\.yml$/, 'certificates.sh'],
  // The strict mode: Traefik lets nobody in without one, and what is left inside
  [/^services\/login\/(box|certificates|context|forGateway|seal|server)\.ts$|^services\/(consoleTls|insideDoor|ownCertificate|sandboxLogs|tcpGateway|tcpRoutes|terminalServer|wake)\.ts$|^services\/executor\/inProcess\/(host|keys)\.ts$|^routes\/certificates\/|^scripts\/certificates\.mjs$|^docker-compose\.yml$|^traefik\/inside\.yml$/, 'certificates-strict.sh'],
  [/^services\/(insideDoor|ownCertificate)\.ts$|^tests\/certificate-calls\.sh$/, 'certificates.sh'],
  [/^tests\/certificate-calls\.sh$|^services\/gateway\//, 'certificates-strict.sh'],
  // What a device without a certificate reaches there: an invitation's page
  [/^services\/invite\/|^services\/login\/(invites|sockets)\.ts$|^services\/ui\/invitePage\.ts$|^ui\/invite\./, 'certificates-strict.sh'],
  // Traefik's entrances for the inside: the sandboxes' calls, and Purgatorium's own request to one, which wakes it
  [/^traefik\/inside\.yml$/, 'certificates.sh'],
  [/^traefik\/inside\.yml$/, 'sablier-wake.sh'],
  // The reader of the sandboxes' own Docker, and what carries its connections and terminals
  [/^services\/inner\/|^services\/(inner\w*|sandboxLogs|termin\w*)\.ts$|^services\/executor\/(innerLink|inProcess\/inner)\.ts$|^tests\/terminal-client\.cjs$/, 'inner-reader.sh'],
  [/^services\/inner\/|^services\/inner\w*\.ts$|^services\/executor\/(innerLink|inProcess\/inner)\.ts$/, 'break-in.sh'],
  // The registry: who may push and pull, its tokens, the scan, the deletes and the garbage collection
  [/^services\/(registry\w*|passwordHash|secretRules|tarReader)\.ts$|^services\/executor\/(registry\w*|inProcess\/registry)\.ts$|^routes\/(v2\/auth|registry|sandboxes\/\[name\]\/registry)\/|^registry\/|^docker-compose\.yml$/, 'registry.sh'],
  // What keeps a break-in into the web away from Docker: the executor's socket and checks, the compose split
  [/^services\/executor\/(checks|followUp|schema|wire|server)\.ts$|^services\/scriptSocket\.ts$|^scripts\/web-call\.mjs$|^services\/web(User|Data|DataRun)\.ts$|^docker-compose\.yml$/, 'break-in.sh'],
]

/** The scripts a workflow can run alone (inputs.only), from its text */
export const scriptsIn = text => new Set([...text.matchAll(/inputs\.only == '([a-z0-9-]+\.sh)'/g)].map(m => m[1]))

/** files: what changed; scripts: those gvisor.yml has. The ones of them to run */
export function pick(files, scripts) {
  const out = new Set()
  for (const f of files.map(s => s.trim()).filter(Boolean)) {
    if (NONE.some(r => r.test(f))) continue
    out.add('egress.sh')
    for (const [r, script] of OWN) if (r.test(f)) out.add(script)
    // A changed script is run itself
    const own = /^tests\/([a-z0-9-]+\.sh)$/.exec(f)?.[1]
    if (own && scripts.has(own)) out.add(own)
  }
  return [...out].sort()
}

/** So many scripts alone at most: each is a runner with a stack of its own, and GitHub runs 20 at once */
export const MOST_ALONE = 8

/** What is started for the scripts of pick: a line each, or one for the whole round, which has them all */
export const starts = picked => (picked.length > MOST_ALONE ? ['gvisor.yml'] : picked.map(s => `gvisor.yml ${s}`))

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { readFileSync } = await import('node:fs')
  const scripts = scriptsIn(readFileSync('.github/workflows/gvisor.yml', 'utf8'))
  for (const line of starts(pick(readFileSync(0, 'utf8').split('\n'), scripts))) console.log(line)
}
