// Which end-to-end runs a change needs (.github/workflows/pr-e2e.yml): the changed files, one a line on stdin; on
// stdout one "sysbox.yml <script>" a line, nothing for a change that needs none. Sysbox only, whatever changed: kata
// and qemu run in the full round (Full e2e), by hand before a new minor version, and with the e2e label.
import { pathToFileURL } from 'node:url'

/** Cannot change how a sandbox runs: documentation, the web UI's pages, unit tests, what only the repository uses */
const NONE = [/^docs\//, /\.md$/, /^mkdocs\.yml$/, /^ui\//, /^services\/ui\//, /^tests\/.*\.test\.ts$/, /^plugins\//, /^sablier-themes\//,
  /^error-pages\//, /^\.github\/(?!workflows\/(sysbox|kata|qemu)\.yml$|actions\/(?!release-))/, /^\.(git|docker)ignore$/, /^\.gitattributes$/, /^(LICENSE|NOTICE|glama\.json|server\.json|vitest\.config\.ts|tsconfig\.json)$/,
  /^tests\/e2e-pick\.mjs$/,
  // The releases' own: tried by release.yml's dry run
  /^(scripts|tests)\/sign-release\.sh$/, /^scripts\/release-state\.sh$/,
  // A measurement of sysbox alone, by hand (sysbox.yml)
  /^(scripts|tests)\/sysbox-bench\.sh$/]

/** Files with a script of their own, run besides egress.sh */
const OWN = [
  [/^services\/backup\//, 'backup.sh'],
  [/^services\/audit\//, 'audit.sh'],
  [/^seccomp\//, 'seccomp.sh'],
  [/^services\/dockerFilter\//, 'docker-filter.sh'],
  [/^services\/lock\w*\.ts$/, 'lock.sh'],
  [/^services\/imageMigration\.ts$/, 'image-migration.sh'],
  [/^(images|templates)\/claude-code/, 'claude-code-container.sh'],
  // An old docker-compose.yml (no p9m-executor) is refused
  [/^services\/executor\/(select|index|required)\.ts$|^services\/dockerFilter\/(listeners\.ts|check\.cjs)$|^check-host\.sh$/, 'old-compose.sh'],
  // The web without root: its files' owners, both ways, and the certificate it serves
  [/^services\/(web(User|Data|DataRun)|tlsConfig|tcpCert)\.ts$|^docker-compose\.yml$/, 'web-user.sh'],
  // The way back to the release before, and what it finds in the web's files
  [/^services\/web(User|Data|DataRun)\.ts$|^docker-compose\.yml$/, 'rollback.sh'],
  // What keeps a break-in into the web away from Docker: the executor's socket and checks, the compose split
  [/^services\/executor\/(checks|schema|wire|server)\.ts$|^services\/scriptSocket\.ts$|^services\/web(User|Data|DataRun)\.ts$|^docker-compose\.yml$/, 'break-in.sh'],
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
