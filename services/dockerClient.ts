import Dockerode from 'dockerode'

/** The Docker socket: DOCKER_HOST's (unix:// only: Docker is never reached over a network), else the usual one. */
export function dockerSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  const host = env.DOCKER_HOST
  if (!host) return '/var/run/docker.sock'
  if (!/^unix:\/\/\/./.test(host)) throw new Error('DOCKER_HOST must be a unix socket')
  return host.slice('unix://'.length)
}

let shared: Dockerode | undefined

/** The host's Docker: one client for all that ask it (a sandbox's own Docker: innerDocker.ts). */
export function dockerode(): Dockerode {
  return shared ??= new Dockerode({ socketPath: dockerSocketPath() })
}
