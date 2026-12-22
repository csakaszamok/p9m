// docker-compose.yml's one-shot p9m-web-data: before p9m starts, gives it its files (services/webData.ts)
import { giveWebItsFiles, letWebReadCerts } from './webData'
import { webUser } from './webUser'

try {
  const user = webUser()
  giveWebItsFiles({
    roots: ['/app/data', '/app/traefik-dynamic', '/run/p9m-web'],
    // The executor's; and p9m-init's, which it writes anew as root on every up and the web never does
    skip: ['/app/data/executor', '/app/traefik-dynamic/errors.yml', '/app/traefik-dynamic/.errors.yml.tmp'],
    user,
  })
  if (user.uid !== 0) letWebReadCerts('/app/certs')
  process.exit(0)
} catch (err) {
  console.error(`[web-data] ${err instanceof Error ? err.message : err}`)
  process.exit(1)
}
