// A single-use link to a project's .p9m folder (its Docker keys among them), as a tar. The agent unpacks it with
// curl | tar: the keys go from Purgatorium to the disk and never pass through the model (copied by hand they get
// garbled, and in an answer they end up in its context and transcript).
import crypto from 'node:crypto'
import { whichSandbox, type WhichSandbox } from './sandboxSsh'
import { strictCa } from './consoleTls'
import { dockerHostName } from './dockerAccess'
import { publicTcp } from './publicPorts'
import { userUrl } from './userHost'
import { rawNameOf } from './naming'

/** How long a link works, from when it was made */
export const PROJECT_LINK_TTL_MS = 5 * 60_000

/** of: the sandbox it is for, no later one of the name. keys, grant: the login service's codes, for the sandbox's keys, and for the token the download also gets when that was agreed to in the browser */
interface Link { sandbox: string; of: WhichSandbox; keys: string; grant: string | null }
const links = new Map<string, Link & { expires: number }>()

/** A new link's token for the sandbox's folder. It holds no key: whoever opens it has no sign-in, so its maker leaves a grant for them */
export function issueProjectLink(sandbox: string, of: WhichSandbox, keys: string, now = Date.now(), grant?: string): string {
  for (const [t, l] of links) if (l.expires <= now) links.delete(t)
  const token = crypto.randomBytes(32).toString('base64url')
  links.set(token, { sandbox, of, keys, grant: grant ?? null, expires: now + PROJECT_LINK_TTL_MS })
  return token
}

/** What the link is for, once; null when unknown, used or expired */
export function takeProjectLink(token: string, now = Date.now()): Link | null {
  const l = links.get(token)
  if (!l) return null
  links.delete(token)
  return l.expires > now ? { sandbox: l.sandbox, of: l.of, keys: l.keys, grant: l.grant } : null
}

/** Which sandbox of this name the owner's is; null: it is another user's by now, or gone. The owner as the listing has it */
export function sandboxOfOwner(sandbox: string, owner: string): WhichSandbox | null {
  const is = whichSandbox(sandbox)
  return is?.owner === owner ? is : null
}

/** The sandbox of this name is still the one the link or the approval was made for */
export function stillTheOne(sandbox: string, of: WhichSandbox): boolean {
  const is = whichSandbox(sandbox)
  return !!is && is.owner === of.owner && is.created === of.created
}

/** The key, the certificate and the CA belong together; throws why not */
export function checkDockerKeys(ca: string, cert: string, key: string): string {
  let k: crypto.KeyObject, c: crypto.X509Certificate, a: crypto.X509Certificate
  try { k = crypto.createPrivateKey(key) } catch { throw new Error('the private key cannot be read') }
  try { c = new crypto.X509Certificate(cert); a = new crypto.X509Certificate(ca) } catch { throw new Error('a certificate cannot be read') }
  if (!c.checkPrivateKey(k)) throw new Error('the private key does not match the certificate')
  if (!c.verify(a.publicKey)) throw new Error('the certificate is not signed by the CA')
  return c.fingerprint256
}

export interface ProjectDirSandbox { name: string; ca_cert?: string; client_cert?: string; client_key?: string; docker_host: string }

/** The .p9m folder's files; the keys are checked first */
export function projectDirFiles(s: ProjectDirSandbox, url: string): Array<{ name: string; data: string; mode?: number }> {
  if (!s.ca_cert || !s.client_cert || !s.client_key) throw new Error(`no Docker keys for ${s.name}`)
  checkDockerKeys(s.ca_cert, s.client_cert, s.client_key)
  return [
    { name: '.p9m/.gitignore', data: '*\n' },
    { name: '.p9m/p9m.env', data: `P9M_URL=${url}\nP9M_SANDBOX=${s.name}\nP9M_DOCKER_HOST=tcp://${publicTcp(s.docker_host)}\n` },
    { name: '.p9m/docker/ca.pem', data: s.ca_cert },
    { name: '.p9m/docker/cert.pem', data: s.client_cert },
    { name: '.p9m/docker/key.pem', data: s.client_key, mode: 0o600 },
  ]
}

/** What project_dir_link and /device/token answer for a link: its url, the unpack command and the docker context commands */
export function projectLinkAnswer(sandbox: string, linkToken: string): { url: string; expires_in: number; command: string; context_commands: string[] } {
  const url = `${userUrl()}/project-dir/${linkToken}`
  const ctx = `p9m-${rawNameOf(sandbox) ?? sandbox}`
  const dir = '<project folder>/.p9m/docker'
  return {
    url,
    expires_in: PROJECT_LINK_TTL_MS / 1000,
    // Nobody gets as far as the link without one
    command: `curl -sf ${strictCa() ? '--cert "<client.pem>" ' : ''}"${url}" | tar -x -C "<project folder>"`,
    context_commands: [
      `docker context rm -f ${ctx}`,
      `docker context create ${ctx} --docker "host=tcp://${publicTcp(dockerHostName(sandbox))},ca=${dir}/ca.pem,cert=${dir}/cert.pem,key=${dir}/key.pem"`,
    ],
  }
}
