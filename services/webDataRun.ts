// docker-compose.yml's one-shot p9m-web-data: before p9m starts, gives it its files (services/webData.ts)
// First: with an old docker-compose.yml it stops here, before a file is touched
import './login/requiredOnce'
import { copyCerts, dropOldRegistryKey, giveGatewayItsFolder, giveKeysItsFolder, giveKeysItsStore, giveReaderItsFolders, giveWebItsFiles } from './webData'

// Nothing here stops the start: the web tries for itself what it can write, and can put anything in its folders
const attempt = (work: () => void) => { try { work() } catch (err) { console.error(`[web-data] ${err instanceof Error ? err.message : err}`) } }
attempt(() => dropOldRegistryKey('/app/data'))
attempt(() => giveWebItsFiles({
  roots: ['/app/data', '/app/traefik-dynamic', '/run/p9m-web'],
  // The executor's, the login service's; and p9m-init's, which it writes anew as root on every up and the web never does
  skip: ['/app/data/executor', '/app/data/login', ...['errors.yml', '.errors.yml.tmp', 'inside.yml', '.inside.yml.tmp'].map(f => `/app/traefik-dynamic/${f}`)],
}))
attempt(() => copyCerts())
attempt(() => giveReaderItsFolders({ ops: '/run/p9m-inner-ops', carry: '/run/p9m-inner-carry' }))
attempt(() => giveGatewayItsFolder('/run/p9m-gateway'))
attempt(() => giveKeysItsFolder('/run/p9m-keys'))
attempt(() => giveKeysItsStore(['/var/lib/p9m-keys', '/var/lib/p9m-keys-master']))
process.exit(0)
