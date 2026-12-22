import { dockerHost } from './p9mHost'
import { modeOf } from './p9mProxy'
import type { Listener } from './proxy'

export const UPSTREAM = '/var/run/docker.sock'

/**
 * Who reaches Docker through docker-filter, each over its own socket in a volume only it mounts. Purgatorium's calls
 * come from p9m-executor (0.24.0); an old docker-compose.yml still has them come from the web service (p9m), under
 * the same rules, until the release that refuses it removes that socket. Either is optional: the one whose volume
 * the docker-compose.yml does not mount is left out.
 */
export function listeners(env: NodeJS.ProcessEnv = process.env): Listener[] {
  const host = dockerHost({ upstream: UPSTREAM, env })
  const mode = modeOf(env.DOCKER_RULES)
  return [
    { client: 'traefik', path: '/run/docker-filter/traefik/docker.sock' },
    { client: 'sablier', path: '/run/docker-filter/sablier/docker.sock' },
    { client: 'executor', path: '/run/docker-filter/executor/docker.sock', host, mode, optional: true },
    { client: 'p9m', path: '/run/docker-filter/p9m/docker.sock', host, mode, optional: true },
  ]
}
