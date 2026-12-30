/**
 * A new sandbox's disk limit, asked of p9m-quota (services/diskQuota) before anything of the sandbox can write: it gets
 * its number before its first volume is made, each volume is put under it while it is empty, and its container before
 * the first start: begun as soon as Docker has made it, and what a start finds undone it does itself. Without that the
 * volume or the start is an error: no new sandbox runs without its limit where limits hold. One that is not in
 * p9m-quota's list was made before there were limits: it gets its number at its next start, while it is stopped, and
 * where that does not work it goes on as it was.
 *
 * Only Node's standard library: this runs in the docker-filter container, beside the Docker socket.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { inTurn, type Listed, type Uses } from '../diskQuota/quota'
import { parseMemory } from '../memorySize'
import { dockerGet, type DockerAnswer } from './p9mHost'

/**
 * Told to whoever asked for the volume or the start. how: it was tried and is over; p9m-quota is not there; or nobody
 * knows, and it may still be at the sandbox's files
 */
export class NoLimit extends Error {
  constructor(readonly why: string, readonly how: 'failed' | 'not there' | 'unknown' = 'failed') { super(`the sandbox's disk limit could not be set: ${why}`) }
}

/** A sandbox's own container (not those beside it, whose programs its user cannot make write). limit: the admin's, a label */
export interface Limited { id: string; sandbox: string; folder: string; limit: string | undefined }
/** running: it is one that runs and is restarted; over: Docker has answered the start, or nobody waits for it */
export interface Starting extends Limited { running: boolean; over: Promise<void> }
export interface DiskLimits {
  /** Before Docker makes a sandbox's volume. False: it has no limit; else `numbered` comes after Docker's answer */
  limited(sandbox: string): Promise<boolean>
  numbered(sandbox: string, volume: string, made: DockerAnswer): Promise<void>
  /** After Docker made a container of a sandbox: its files get their number now, and its start need not wait for that. Never throws: where it does not work, the start does it */
  made(c: Limited): Promise<void>
  /** Before a container of a sandbox starts */
  start(c: Starting): Promise<void>
  /** What each sandbox uses now, as the kernel counts it. Throws while p9m-quota, which limits them, does not answer */
  uses(): Promise<Uses>
  /** A limit the admin changed, at once. False: this one has none yet */
  change(sandbox: string, limit: number | null): Promise<boolean>
  /** After Docker removed a volume of a sandbox: with the last one its number is free */
  removed(sandbox: string): Promise<void>
}

export const DISK_LIMIT = 'p9m.disk_limit'
const PROJECT = 'com.docker.compose.project'
const NOT_THERE = ['ENOENT', 'ECONNREFUSED']
const MINUTE = 60_000
type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)

/** What Docker says of a container: whether it runs, or is about to again */
export const runs = (inspected: unknown): boolean => {
  const state = isObj(inspected) && isObj(inspected.State) ? inspected.State : {}
  return state.Running === true || state.Restarting === true
}

/** A tar with one empty file in it: what Docker takes to put a file into a container */
export function tarOfEmpty(name: string): Buffer {
  const head = Buffer.alloc(512)
  const put = (at: number, text: string) => head.write(text, at, 'latin1')
  put(0, name); put(100, '0000600\0'); put(108, '0000000\0'); put(116, '0000000\0'); put(124, '00000000000\0'); put(136, '00000000000\0')
  // The sum is made with its own place full of spaces
  put(148, '        '); put(156, '0'); put(257, 'ustar\x0000')
  put(148, `${head.reduce((sum, b) => sum + b, 0).toString(8).padStart(6, '0')}\0 `)
  return Buffer.concat([head, Buffer.alloc(1024)])
}

function call(socketPath: string, method: string, path: string, type: string, body: Buffer, timeout = 2 * MINUTE): Promise<DockerAnswer> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, method, path, headers: { host: 'docker', 'content-type': type, 'content-length': body.length }, agent: false, timeout }, res => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('error', reject)
      res.on('end', () => {
        let said: unknown = null
        try { said = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { /* nothing, or not JSON */ }
        resolve({ status: res.statusCode ?? 502, body: said })
      })
    })
    req.on('timeout', () => req.destroy(new Error(`no answer in ${timeout / MINUTE} minutes, it may still be at it. Try again later`)))
    req.on('error', reject)
    req.end(body)
  })
}

/** socket, file: p9m-quota's. waitMs: how long it may take to come up, e.g. when all of Purgatorium was just started */
export function diskLimits(o: { upstream: string; socket: string; file: string; log: (line: string) => void; waitMs?: number }): DiskLimits {
  const list = (): Listed | null => {
    try { return JSON.parse(fs.readFileSync(o.file, 'utf8')) as Listed } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw err
    }
  }

  /** p9m-quota's answer; null: it is not there, and the disk had no limits when it last was */
  async function ask(what: string, body: Obj, timeout?: number): Promise<Obj | null> {
    const until = Date.now() + (o.waitMs ?? 20_000)
    for (;;) {
      try {
        const { status, body: said } = await call(o.socket, 'POST', `/${what}`, 'application/json', Buffer.from(JSON.stringify(body)), timeout)
        if (status === 200 && isObj(said)) return said
        throw new NoLimit(isObj(said) && typeof said.error === 'string' ? said.error : `p9m-quota answered ${status}`)
      } catch (err) {
        if (err instanceof NoLimit) throw err
        const code = (err as NodeJS.ErrnoException).code ?? ''
        if (!NOT_THERE.includes(code)) throw new NoLimit(`p9m-quota: ${err instanceof Error ? err.message : String(err)}`, 'unknown')
      }
      if (list()?.hard === false) { o.log(`p9m-quota is not running: ${what} ${String(body.sandbox)} goes on, its disk had no limits`); return null }
      if (Date.now() >= until) throw new NoLimit('p9m-quota is not running. On the server, docker compose up -d starts it, and docker compose logs p9m-quota says why it stopped', 'not there')
      await new Promise(resolve => setTimeout(resolve, 250))
    }
  }

  /** Whether p9m-quota is there now */
  const listens = () => new Promise<boolean>(resolve => {
    const socket = net.connect(o.socket, () => { socket.destroy(); resolve(true) })
    socket.on('error', () => resolve(false))
  })

  async function volumesOf(sandbox: string): Promise<string[]> {
    const answer = await dockerGet(o.upstream, `/volumes?filters=${encodeURIComponent(JSON.stringify({ label: [`${PROJECT}=${sandbox}`] }))}`)
    if (answer.status !== 200 || !isObj(answer.body)) throw new Error('docker-filter cannot list volumes')
    return Array.isArray(answer.body.Volumes) ? answer.body.Volumes.map(v => String(isObj(v) ? v.Name : '')).filter(v => v.startsWith(`${sandbox}_`)) : []
  }

  /** A container's own files, and those of its sandbox's volumes that have no number yet */
  async function numberedAll({ id: container, sandbox, folder, limit, running }: Omit<Starting, 'over'>, timeout?: number): Promise<void> {
    const volumes = await volumesOf(sandbox)
    // Docker says nowhere which folder a container's own files are in: p9m-quota finds it by a file put there
    const mark = `.p9m-quota-${crypto.randomBytes(16).toString('hex')}`
    const put = await call(o.upstream, 'PUT', `/containers/${container}/archive?path=%2F`, 'application/x-tar', tarOfEmpty(mark))
    if (put.status !== 200) throw new NoLimit(`Docker takes no file into the container (${put.status}${isObj(put.body) && typeof put.body.message === 'string' ? `: ${put.body.message.slice(0, 200)}` : ''})`)
    await ask('container', { sandbox, container, folder, mark, limit: parseMemory(limit), volumes, stopped: !running }, timeout)
  }

  /** What has to be done before this start: nothing, where nothing holds or an old one runs, whose files are in use */
  function needs({ id, sandbox, running }: Omit<Starting, 'over'>): 'nothing' | 'room' | 'number' | 'old' {
    const now = list(), has = now?.sandboxes[sandbox]
    if (!now?.hard) return 'nothing'
    if (has && !has.unfinished) return has.containers.includes(id) ? 'room' : 'number'
    return running ? 'nothing' : 'old'
  }

  async function beforeStart(c: Starting): Promise<void> {
    const { sandbox } = c, need = needs(c)
    // Its files have their number: it starts whether p9m-quota runs or not. A full one gets a little room for it
    if (need === 'room') await call(o.socket, 'POST', '/start', 'application/json', Buffer.from(JSON.stringify({ sandbox })), 3000).catch((err: unknown) => o.log(`p9m-quota, before a start of ${sandbox}: ${err instanceof Error ? err.message : String(err)}`))
    if (need === 'number') await numberedAll(c)
    if (need !== 'old') return
    // Made before there were limits
    try {
      // It is there at all, before a file is put into the container for it, and done with what a docker-filter that is
      // gone asked of it
      await ask('start', { sandbox }, 30 * MINUTE)
      if (needs(c) === 'old') { await numberedAll(c, 30 * MINUTE); return }
    } catch (err) {
      if (!(err instanceof NoLimit)) throw err
      // Rather without a limit, as before, than not at all. But not while its files may still be gone through, or where
      // that ended halfway: with the number on some of them only, not everything can be moved, and nothing holds it
      const has = list()?.sandboxes[sandbox]
      if (has?.unfinished && !has.held && err.how === 'failed') throw new NoLimit(`its files were gone through for that only halfway, and it does not start before they all were. The next start tries again; docker compose logs p9m-quota says what went wrong (${err.why})`)
      if (err.how === 'unknown' || (has?.unfinished && !has.held)) throw err
      o.log(`WARNING: ${sandbox}, made before there were disk limits, starts ${has?.held ? 'with some of its files outside its limit' : 'without one'}, until its next start: ${err.message}`)
      return
    }
    await beforeStart(c)
  }
  const turns = inTurn()

  return {
    async limited(sandbox) {
      if (list()?.sandboxes[sandbox]) return true
      // fresh: it has nothing on the disk yet that a limit would come too late for
      return (await ask('sandbox', { sandbox, fresh: !(await volumesOf(sandbox)).length }))?.limited === true
    },
    async numbered(sandbox, volume, made) {
      // Docker answers with the one that is there when the name is taken: another project's stays as it is
      const labels = isObj(made.body) && isObj(made.body.Labels) ? made.body.Labels : {}
      if (labels[PROJECT] === sandbox) await ask('volume', { sandbox, volume })
    },
    async made(c) {
      const first = { ...c, running: false }
      // A start that comes meanwhile waits for this one, and finds it done
      await turns(c.sandbox, async () => {
        if (needs(first) !== 'number') return
        // Not waited for here, and nothing is put into the container that nobody would take out again
        if (!await listens()) throw new NoLimit('p9m-quota is not running', 'not there')
        await numberedAll(first)
      }).catch((err: unknown) =>
        o.log(`${c.sandbox}'s new container has no disk limit yet, its start sets it: ${err instanceof NoLimit ? err.why : err instanceof Error ? err.message : String(err)}`))
    },
    async start(c) {
      if (['nothing', 'room'].includes(needs(c))) return beforeStart(c)
      // One start after the other until Docker has answered: the next one sees that the sandbox runs, and that its files
      // are in use
      return new Promise((resolve, reject) => {
        void turns(c.sandbox, async () => {
          const inspected = await dockerGet(o.upstream, `/containers/${c.id}/json`)
          await beforeStart({ ...c, running: runs(inspected.body) })
        }).then(resolve, reject)
        void turns(c.sandbox, () => c.over)
      })
    },
    async uses() {
      const now = list()
      if (!now?.hard) return { hard: false, why: now ? now.why : 'p9m-quota did not run yet', sandboxes: {} }
      const { status, body } = await call(o.socket, 'POST', '/uses', 'application/json', Buffer.from('{}'), 5000)
      if (status !== 200) throw new Error(isObj(body) && typeof body.error === 'string' ? body.error : `p9m-quota answered ${status}`)
      return body as Uses
    },
    async change(sandbox, limit) {
      return !!list()?.sandboxes[sandbox]?.held && (await ask('limit', { sandbox, limit }, MINUTE))?.limited === true
    },
    async removed(sandbox) {
      if (!list()?.sandboxes[sandbox] || (await volumesOf(sandbox)).length) return
      // Gone it is; p9m-quota finds out by itself when it starts
      await ask('gone', { sandbox }).catch((err: unknown) => o.log(`the disk number of ${sandbox}, which was removed, is not free yet: ${err instanceof Error ? err.message : String(err)}`))
    },
  }
}
