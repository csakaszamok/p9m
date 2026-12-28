import { strictCa } from './consoleTls'
import { hasDocker } from './capabilities'
import { dockerAccessInfo, type DockerAccess } from './dockerAccess'
import { tcpHost } from './domains'

/**
 * Where nobody gets in without a client certificate, a sandbox's Docker is reached with one alone (services/gateway):
 * its `-docker` address is closed, and the keys that belong to it open nothing.
 */
export const byCertificateOnly = (): boolean => strictCa() !== null

export const NO_KEYS = 'This server lets nobody in without a client certificate, and no Docker keys are given out: the certificate opens the sandbox\'s Docker too. For a project, in Purgatorium: the sandbox, Let your agent deploy…, Connect a project'

/** What a route that gives Docker keys answers there; null: it goes on */
export const noKeysResponse = (): Response | null =>
  byCertificateOnly() ? Response.json({ error: NO_KEYS }, { status: 409, headers: { 'Cache-Control': 'no-store' } }) : null

/** What a create answers: the keys to the new sandbox's Docker only where they open it */
export function withoutDeadKeys<T extends object>(made: T): Omit<T, 'ca_cert' | 'client_cert' | 'client_key'> {
  if (!byCertificateOnly()) return made
  const { ca_cert: _ca, client_cert: _cert, client_key: _key, ...rest } = made as T & { ca_cert?: unknown; client_cert?: unknown; client_key?: unknown }
  return rest as Omit<T, 'ca_cert' | 'client_cert' | 'client_key'>
}

/** docker_access as the API gives it */
export function dockerAccessNow(name: string, status: string): DockerAccess {
  const info = dockerAccessInfo(name, status)
  // p9m-gateway goes on to it by the sandbox's own name: the names in its certificate do not matter
  return byCertificateOnly() && hasDocker(name) ? { ...info, host: tcpHost(name, 'docker'), state: 'ready', certificate: true } : info
}
