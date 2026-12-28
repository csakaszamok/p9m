import { readSandboxFile } from './sandboxFs'
import { appsDomain } from './domains'
import { otherHttpsPort } from './publicPorts'
import path from 'path'
import forge from 'node-forge'
import { rawNameOf } from './naming'
import { sandboxParent } from './sandboxPaths'

/** `<raw>-docker.<domain>`: where a Docker CLI reaches this sandbox's dockerd (TLS passed through). */
export function dockerHostName(name: string, domain = appsDomain()): string {
  return `${rawNameOf(name) ?? name}-docker.${domain}`
}

/** Whether the sandbox's dockerd certificate carries the docker name (sandboxes made before do not). */
export function dockerAccessState(name: string, usersDir = sandboxParent(name)): 'ready' | 'needs-certs' {
  try {
    const cert = forge.pki.certificateFromPem(readSandboxFile(path.join(usersDir, name), 'certs/server/cert.pem', 64 * 1024))
    const ext = cert.getExtension('subjectAltName') as { altNames?: Array<{ value?: string }> } | null
    return (ext?.altNames ?? []).some(a => a.value === dockerHostName(name)) ? 'ready' : 'needs-certs'
  } catch { return 'needs-certs' }
}

/** certificate: it takes a client certificate of this server, and no keys of the sandbox's own (dockerByCertificate.ts) */
export interface DockerAccess { host: string; port?: number; state: 'ready' | 'needs-certs'; certificate?: true; hint?: string }

/**
 * What the API says about a sandbox's Docker access. While it does not run, a Docker connection does not wake it
 * (Docker Desktop reconnects to every context at once) and the client sees only EOF: the hint says what to do.
 */
export function dockerAccessInfo(name: string, status: string, usersDir = sandboxParent(name)): DockerAccess {
  const info: DockerAccess = { host: dockerHostName(name), ...otherHttpsPort(), state: dockerAccessState(name, usersDir) }
  if (status !== 'running') info.hint = `Asleep: a Docker connection does not wake it. Start it first (POST /sandboxes/${name}/start).`
  return info
}
