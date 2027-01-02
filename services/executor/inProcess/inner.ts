import { InnerError } from '../../inner/carry'
import { NO_DOCKER } from '../../noDocker'
import type { InnerOp, RawAnswer } from '../innerLink'
import type { Handler } from '../ops'

/** What is asked of a sandbox's own Docker, by the reader (services/inner): its answer is handed on as it comes. And the keys to it, which no reader is asked for */

const ask = async (op: InnerOp, name: string): Promise<RawAnswer> => {
  const { askInner, wholeAnswer } = await import('../innerLink')
  return wholeAnswer(name, await askInner(op, { name }))
}
/** As what the web makes of it (client.ts): in this process nobody looks into it */
const as = <T>(answer: RawAnswer): T => answer as unknown as T

/** Why a connection fails while the sandbox's Docker is not listening yet (undefined: dropped as the sandbox stopped) */
const NOT_YET = new Set<unknown>([undefined, 'closed', 'CLOSED', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'EHOSTUNREACH', 'ETIMEDOUT'])

/** How long after the sandbox's start its Docker may take a connection and say nothing yet */
const STARTING_MS = 90_000
async function startedJustNow(name: string): Promise<boolean> {
  const state = await (await import('../../docker')).containerRunState(name).catch(() => null)
  return !!state?.running && Date.now() - Date.parse(state.startedAt) < STARTING_MS
}

/** For a tab: a Docker that only starts is told by its code (filesRoute.ts) */
async function forTab(op: 'containers' | 'volumes', name: string): Promise<RawAnswer> {
  try { return await ask(op, name) } catch (err) {
    if (!(err instanceof InnerError)) throw err
    const starting = err.why === 'timeout' ? await startedJustNow(name) : err.why === 'refused' && NOT_YET.has(err.cause)
    throw starting ? Object.assign(new InnerError(err.why, name), { code: 'docker_starting' }) : err
  }
}

const SAID_EVERY_MS = 3_600_000
const said = new Map<string, number>()

const apps: Handler<'inner.apps'> = async (_caller, { name }) => {
  try { return as(await ask('apps', name)) } catch (err) {
    // The sandbox's fault is no news, and is asked for again every 10 s. Our own would be seen nowhere else: the audit log
    // leaves both out. Once an hour, for each sandbox
    const { ReaderSaid } = await import('../innerLink')
    const theirs = err instanceof InnerError || err instanceof ReaderSaid || (err as Error | null)?.message === NO_DOCKER
    if (!theirs && Date.now() - (said.get(name) ?? -Infinity) >= SAID_EVERY_MS) {
      said.set(name, Date.now())
      console.error('[apps] %s: its containers could not be asked for:', name, err)
    }
    throw err
  }
}

const containers: Handler<'inner.containers'> = async (_caller, { name }) => as(await forTab('containers', name))

const volumes: Handler<'inner.volumes'> = async (_caller, { name }) => as(await forTab('volumes', name))

const inUse: Handler<'inner.inUse'> = async (_caller, { name }) => {
  // Its starter stack is being fetched and unpacked: that is work too
  if ((await import('../starterStack')).stackUnderWay(name)) return { working: true, open: false }
  return as(await ask('inUse', name))
}

const keys: Handler<'inner.keys'> = async (_caller, { name }) => {
  const { hasDocker } = await import('../../capabilities')
  if (!hasDocker(name)) throw new Error(NO_DOCKER)
  const [{ readSandboxFileIfAny }, { sandboxParent }] = await Promise.all([import('../../sandboxFs'), import('../../sandboxPaths')])
  // No link is followed: the sandbox could write this folder before 0.12.22
  const read = (f: string) => readSandboxFileIfAny(`${sandboxParent(name)}/${name}`, `certs/client/${f}`, 64 * 1024) ?? ''
  return { ca_cert: read('ca.pem'), client_cert: read('cert.pem'), client_key: read('key.pem') }
}

export const innerOps = { 'inner.apps': apps, 'inner.containers': containers, 'inner.volumes': volumes, 'inner.inUse': inUse, 'inner.keys': keys }
