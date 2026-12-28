import { strictCa } from './consoleTls'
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

/** docker_access as the API gives it */
export function dockerAccessNow(name: string, status: string): DockerAccess {
  const info = dockerAccessInfo(name, status)
  // p9m-gateway goes on to it by the sandbox's own name: the names in its certificate do not matter
  return byCertificateOnly() ? { ...info, host: tcpHost(name, 'docker'), state: 'ready', certificate: true } : info
}
