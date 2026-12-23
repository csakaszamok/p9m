import { createRequire } from 'node:module'
import Dockerode from 'dockerode'

// Node's own http in place of docker-modem's layer over it (follow-redirects), in the copy dockerode uses: Docker never
// redirects, and an address that layer does not know would end this process
const ofDockerode = createRequire(createRequire(`${process.cwd()}/`).resolve('dockerode'))
Object.assign(ofDockerode('docker-modem/lib/http') as object, { http: ofDockerode('http') as unknown, https: ofDockerode('https') as unknown })

/** The Docker socket: DOCKER_HOST's (unix:// only: Docker is never reached over a network), else the usual one. */
export function dockerSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  const host = env.DOCKER_HOST
  if (!host) return '/var/run/docker.sock'
  if (!/^unix:\/\/\/./.test(host)) throw new Error('DOCKER_HOST must be a unix socket')
  return host.slice('unix://'.length)
}

let shared: Dockerode | undefined

/** The host's Docker: one client for all that ask it (a sandbox's own Docker: inner/docker.ts). */
export function dockerode(): Dockerode {
  return shared ??= new Dockerode({ socketPath: dockerSocketPath() })
}
