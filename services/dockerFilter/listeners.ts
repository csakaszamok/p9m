import { dockerHost } from './p9mHost'
import { modeOf } from './p9mProxy'
import type { Listener } from './proxy'

export const UPSTREAM = '/var/run/docker.sock'

/**
 * Who reaches Docker through docker-filter, each over its own socket in a volume only it mounts. Purgatorium's calls
 * come from p9m-executor only. Its socket is optional: an old docker-compose.yml, which the web service refuses, mounts
 * no volume for it, and Traefik and Sablier must keep theirs.
 */
export function listeners(env: NodeJS.ProcessEnv = process.env): Listener[] {
  const host = dockerHost({ upstream: UPSTREAM, env })
  const mode = modeOf(env.DOCKER_RULES)
  return [
    { client: 'traefik', path: '/run/docker-filter/traefik/docker.sock' },
    { client: 'sablier', path: '/run/docker-filter/sablier/docker.sock', host, mode },
    { client: 'executor', path: '/run/docker-filter/executor/docker.sock', host, mode, optional: true },
  ]
}
