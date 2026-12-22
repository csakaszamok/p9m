// docker-compose.yml's one-shot p9m-web-data: before p9m starts, gives it its files (services/webData.ts)
import { copyCerts, giveWebItsFiles } from './webData'
import { webUser } from './webUser'

let user: ReturnType<typeof webUser>
try { user = webUser() } catch (err) {
  console.error(`[web-data] ${err instanceof Error ? err.message : err}`)
  process.exit(1)
}
// Only a wrong setting stops the start: the web tries for itself what it can write, and can put anything in its folders
const attempt = (work: () => void) => { try { work() } catch (err) { console.error(`[web-data] ${err instanceof Error ? err.message : err}`) } }
attempt(() => giveWebItsFiles({
  roots: ['/app/data', '/app/traefik-dynamic', '/run/p9m-web'],
  // The executor's; and p9m-init's, which it writes anew as root on every up and the web never does
  // data/login: the login service's from 0.26 on, there after a rollback
  skip: ['/app/data/executor', '/app/data/login', '/app/traefik-dynamic/errors.yml', '/app/traefik-dynamic/.errors.yml.tmp'],
  user,
}))
attempt(() => copyCerts({ user }))
process.exit(0)
