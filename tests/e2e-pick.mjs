// Which end-to-end runs a change needs (.github/workflows/pr-e2e.yml): the changed files, one a line on stdin; on
// stdout one "<workflow> <script>" a line, nothing for a change that needs none. The full round (every script, every
// runtime, every template) is the nightly one, and the e2e label's.
import { pathToFileURL } from 'node:url'

/** Cannot change how a sandbox runs: documentation, the web UI's pages, unit tests, what only the repository uses */
const NONE = [/^docs\//, /\.md$/, /^mkdocs\.yml$/, /^ui\//, /^services\/ui\//, /^tests\/.*\.test\.ts$/, /^plugins\//, /^sablier-themes\//,
  /^error-pages\//, /^\.github\/(?!workflows\/(sysbox|kata|qemu)\.yml$|actions\/)/, /^\.(git|docker)ignore$/, /^\.gitattributes$/, /^(LICENSE|NOTICE|glama\.json|server\.json|vitest\.config\.ts|tsconfig\.json)$/,
  /^tests\/e2e-pick\.mjs$/]

/** Behaves differently in each runtime: the gateway, the networks, the runtimes themselves, the Docker filter */
const EVERY_RUNTIME = [/^images\/egress\//, /^services\/egress\//, /^services\/dockerFilter\//, /^runtimes\//, /^tests\/(egress|sandbox-exec)\.sh$/, /^\.github\/actions\//,
  /^services\/(runtimeLoader|defaultRuntime|guestExec|sandboxSubnet|networkMigration|outboundNet|imageMigration|compose)\.ts$/]

/** Files with a script of their own, run on sysbox besides egress.sh */
const OWN = [
  [/^services\/backup\//, 'backup.sh'],
  [/^services\/audit\//, 'audit.sh'],
  [/^services\/dockerFilter\//, 'docker-filter.sh'],
  [/^services\/lock\w*\.ts$/, 'lock.sh'],
  [/^services\/imageMigration\.ts$/, 'image-migration.sh'],
  [/^(images|templates)\/claude-code/, 'claude-code-container.sh'],
]

/** The scripts each workflow can run alone (inputs.only), from its text */
export const scriptsIn = text => new Set([...text.matchAll(/inputs\.only == '([a-z0-9-]+\.sh)'/g)].map(m => m[1]))

/** files: what changed; onSysbox: the scripts sysbox.yml runs. A list of [workflow, script]. */
export function pick(files, onSysbox) {
  const out = new Set()
  for (const f of files.map(s => s.trim()).filter(Boolean)) {
    if (NONE.some(r => r.test(f))) continue
    out.add('sysbox.yml egress.sh')
    if (EVERY_RUNTIME.some(r => r.test(f))) for (const w of ['kata.yml', 'qemu.yml']) out.add(`${w} egress.sh`)
    const wf = /^\.github\/workflows\/(kata|qemu)\.yml$/.exec(f)
    if (wf) out.add(`${wf[1]}.yml egress.sh`)
    if (/^services\/kataVersion\.ts$|^scripts\/install-kata\.sh$/.test(f)) out.add('kata.yml egress.sh')
    if (/^services\/qemuHost\.ts$/.test(f)) out.add('qemu.yml egress.sh')
    for (const [r, script] of OWN) if (r.test(f)) out.add(`sysbox.yml ${script}`)
    // A changed script is run itself (a measurement is not: egress-load.sh)
    const own = /^tests\/([a-z0-9-]+\.sh)$/.exec(f)?.[1]
    if (own && own !== 'egress-load.sh' && onSysbox.has(own)) out.add(`sysbox.yml ${own}`)
  }
  return [...out].sort().map(l => l.split(' '))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { readFileSync } = await import('node:fs')
  const onSysbox = scriptsIn(readFileSync('.github/workflows/sysbox.yml', 'utf8'))
  for (const [w, s] of pick(readFileSync(0, 'utf8').split('\n'), onSysbox)) console.log(`${w} ${s}`)
}
