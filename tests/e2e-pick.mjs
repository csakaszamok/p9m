// Which end-to-end runs a change needs (.github/workflows/pr-e2e.yml): the changed files, one a line on stdin; on
// stdout one "sysbox.yml <script>" a line, nothing for a change that needs none. Sysbox only, whatever changed: kata,
// qemu and gvisor run in the full round (Full e2e), by hand before a new minor version, and with the e2e label.
import { pathToFileURL } from 'node:url'

/** Cannot change how a sandbox runs: documentation, the web UI's pages, unit tests, what only the repository uses */
const NONE = [/^docs\//, /\.md$/, /^mkdocs\.yml$/, /^ui\//, /^services\/ui\//, /^tests\/.*\.test\.ts$/, /^plugins\//, /^sablier-themes\//,
  /^error-pages\//, /^\.github\/(?!workflows\/(sysbox|kata|qemu|gvisor)\.yml$|actions\/(?!release-))/, /^\.(git|docker)ignore$/, /^\.gitattributes$/, /^(LICENSE|NOTICE|glama\.json|server\.json|vitest\.config\.ts|tsconfig\.json)$/,
  /^tests\/e2e-pick\.mjs$/,
  // The releases' own: tried by release.yml's dry run
  /^(scripts|tests)\/sign-release\.sh$/, /^scripts\/release-state\.sh$/,
  // A measurement of sysbox alone, by hand (sysbox.yml)
  /^(scripts|tests)\/sysbox-bench\.sh$/]

/** Files with a script of their own, run besides egress.sh */
const OWN = [
  // restoreAsNew, followUp: the web's steps of a restore as new
  [/^services\/backup\/|^services\/(restoreAsNew|executor\/followUp)\.ts$/, 'backup.sh'],
  // restore-backups.mjs makes the sandboxes through it
  [/^scripts\/(web-call|restore-backups)\.mjs$/, 'backup.sh'],
  // A copy goes through the scripts' socket, each step with a proof of its own
  [/^services\/scriptSocket\.ts$|^services\/login\/(context|server)\.ts$|^scripts\/(web-call|clone-sandbox)\.mjs$/, 'clone-sandbox.sh'],
  [/^services\/audit\//, 'audit.sh'],
  // The ready sandboxes: made for nobody, then given
  [/^services\/executor\/pool\/|^services\/poolSetting\.ts$/, 'pool.sh'],
  [/^seccomp\//, 'seccomp.sh'],
  [/^services\/dockerFilter\//, 'docker-filter.sh'],
  [/^services\/lock\w*\.ts$/, 'lock.sh'],
  [/^services\/imageMigration\.ts$/, 'image-migration.sh'],
  [/^(images|templates)\/claude-code/, 'claude-code-container.sh'],
  [/^templates\/(portainer|tcp-demo)\//, 'templates.sh'],
  // An old docker-compose.yml (no p9m-executor, or no p9m-login) is refused, and so is another version's data
  [/^services\/versionStep\.ts$|^services\/executor\/(select|index|required|requiredVersion)\.ts$|^services\/login\/(select|required\w*)\.ts$|^services\/dockerFilter\/(listeners\.ts|check\.cjs)$|^check-host\.sh$/, 'old-compose.sh'],
  // The web without root: its files' owners, and the certificate it serves
  [/^services\/(web(User|Data|DataRun)|tlsConfig|tcpCert)\.ts$|^docker-compose\.yml$/, 'web-user.sh'],
  // The upgrade that makes every sandbox anew, and what decides whether one can be; and the lists it moves
  [/^services\/(subpath(Form|Migration)|composeFiles|hostMounts)\.ts$|^services\/executor\/(moveState|notMadeAgain|hostFolders|background|systemBase)\.ts$|^services\/login\/(data|moveData)\.ts$/, 'subpath-upgrade.sh'],
  // The upgrade that makes only the containers beside a sandbox anew
  [/^services\/besideUsers\.ts$|^services\/egress\/(renew|migration|moveNote|beforeStart)\.ts$/, 'beside-upgrade.sh'],
  // What a sandbox's containers mount, who makes those volumes, and what a refused start says and does
  [/^services\/dockerFilter\/(subpaths|ownVolumes|systemVolumes|p9mRules)\.ts$|^services\/(mountRefusal|composeFiles)\.ts$|^services\/executor\/(refusedStarts|holders)\.ts$|^runtimes\/sysbox(-vm)?\.yaml$/, 'executor-host.sh'],
  // Who is asking: every way in, and a break-in without a proof. The modules beside login/ are only its own
  [/^services\/login\/|^services\/(principal|cookies|tokens|sshKeys|session|oidc|loginGuard|executor\/proof)\.ts$|^docker-compose\.yml$|^tests\/compose\/oidc-provider\./, 'login.sh'],
  [/^services\/login\/|^services\/(principal|cookies|tokens|sshKeys|session|oidc|loginGuard|executor\/proof)\.ts$/, 'break-in.sh'],
  // The reader of the sandboxes' own Docker, and what carries its connections and terminals
  [/^services\/inner\/|^services\/(inner\w*|sandboxLogs|termin\w*)\.ts$|^services\/executor\/(innerLink|inProcess\/inner)\.ts$|^tests\/terminal-client\.cjs$/, 'inner-reader.sh'],
  [/^services\/inner\/|^services\/inner\w*\.ts$|^services\/executor\/(innerLink|inProcess\/inner)\.ts$/, 'break-in.sh'],
  // The registry: who may push and pull, its tokens, the scan, the deletes and the garbage collection
  [/^services\/(registry\w*|passwordHash|secretRules|tarReader)\.ts$|^services\/executor\/(registry\w*|inProcess\/registry)\.ts$|^routes\/(v2\/auth|registry|sandboxes\/\[name\]\/registry)\/|^registry\/|^docker-compose\.yml$/, 'registry.sh'],
  // What keeps a break-in into the web away from Docker: the executor's socket and checks, the compose split
  [/^services\/executor\/(checks|followUp|schema|wire|server)\.ts$|^services\/scriptSocket\.ts$|^scripts\/web-call\.mjs$|^services\/web(User|Data|DataRun)\.ts$|^docker-compose\.yml$/, 'break-in.sh'],
]

/** The scripts each workflow can run alone (inputs.only), from its text */
export const scriptsIn = text => new Set([...text.matchAll(/inputs\.only == '([a-z0-9-]+\.sh)'/g)].map(m => m[1]))

/** files: what changed; onSysbox: the scripts sysbox.yml runs. A list of [workflow, script]. */
export function pick(files, onSysbox) {
  const out = new Set()
  for (const f of files.map(s => s.trim()).filter(Boolean)) {
    if (NONE.some(r => r.test(f))) continue
    out.add('sysbox.yml egress.sh')
    for (const [r, script] of OWN) if (r.test(f)) out.add(`sysbox.yml ${script}`)
    // A changed script is run itself (a measurement or a rehearsal by hand is not)
    const own = /^tests\/([a-z0-9-]+\.sh)$/.exec(f)?.[1]
    if (own && !['egress-load.sh', 'sysbox-upgrade.sh'].includes(own) && onSysbox.has(own)) out.add(`sysbox.yml ${own}`)
  }
  return [...out].sort().map(l => l.split(' '))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { readFileSync } = await import('node:fs')
  const onSysbox = scriptsIn(readFileSync('.github/workflows/sysbox.yml', 'utf8'))
  for (const [w, s] of pick(readFileSync(0, 'utf8').split('\n'), onSysbox)) console.log(`${w} ${s}`)
}
