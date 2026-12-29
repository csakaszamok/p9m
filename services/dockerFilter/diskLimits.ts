/**
 * A new sandbox's disk limit, asked of p9m-quota (services/diskQuota) before anything of the sandbox can write: it gets
 * its number before its first volume is made, each volume is put under it while it is empty, and its container before
 * the first start. Without that the volume or the start is an error: no new sandbox runs without its limit where limits
 * hold. One that is not in p9m-quota's list (made before there were limits, or where the disk has none) goes on as it was.
 *
 * Only Node's standard library: this runs in the docker-filter container, beside the Docker socket.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import type { Listed } from '../diskQuota/quota'
import { parseMemory } from '../memorySize'
import { dockerGet, type DockerAnswer } from './p9mHost'

/** Told to whoever asked for the volume or the start */
export class NoLimit extends Error {
  constructor(why: string) { super(`the sandbox's disk limit could not be set: ${why}`) }
}

/** A sandbox's own container (not those beside it, whose programs its user cannot make write). limit: the admin's, a label */
export interface Starting { id: string; sandbox: string; folder: string; limit: string | undefined; volumes: string[] }
export interface DiskLimits {
  /** Before Docker makes a sandbox's volume. False: it has no limit; else `numbered` comes after Docker's answer */
  limited(sandbox: string): Promise<boolean>
  numbered(sandbox: string, volume: string, made: DockerAnswer): Promise<void>
  /** Before a container of a sandbox starts */
  start(c: Starting): Promise<void>
}

export const DISK_LIMIT = 'p9m.disk_limit'
const PROJECT = 'com.docker.compose.project'
const NOT_THERE = ['ENOENT', 'ECONNREFUSED']
type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)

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

function call(socketPath: string, method: string, path: string, type: string, body: Buffer, timeout = 120_000): Promise<DockerAnswer> {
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
    req.on('timeout', () => req.destroy(new Error(`no answer in ${timeout / 1000} seconds`)))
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
  async function ask(what: string, body: Obj): Promise<Obj | null> {
    const until = Date.now() + (o.waitMs ?? 20_000)
    for (;;) {
      try {
        const { status, body: said } = await call(o.socket, 'POST', `/${what}`, 'application/json', Buffer.from(JSON.stringify(body)))
        if (status === 200 && isObj(said)) return said
        throw new NoLimit(isObj(said) && typeof said.error === 'string' ? said.error : `p9m-quota answered ${status}`)
      } catch (err) {
        if (err instanceof NoLimit) throw err
        const code = (err as NodeJS.ErrnoException).code ?? ''
        if (!NOT_THERE.includes(code)) throw new NoLimit(`p9m-quota: ${err instanceof Error ? err.message : String(err)}`)
      }
      if (list()?.hard === false) { o.log(`p9m-quota is not running: ${what} ${String(body.sandbox)} goes on, its disk had no limits`); return null }
      if (Date.now() >= until) throw new NoLimit('p9m-quota is not running. On the server, docker compose up -d starts it, and docker compose logs p9m-quota says why it stopped')
      await new Promise(resolve => setTimeout(resolve, 250))
    }
  }

  /** It has nothing on the disk yet that a limit would come too late for */
  async function isFresh(sandbox: string): Promise<boolean> {
    const answer = await dockerGet(o.upstream, `/volumes?filters=${encodeURIComponent(JSON.stringify({ label: [`${PROJECT}=${sandbox}`] }))}`)
    if (answer.status !== 200 || !isObj(answer.body)) throw new Error('docker-filter cannot list volumes')
    return !Array.isArray(answer.body.Volumes) || !answer.body.Volumes.length
  }

  return {
    async limited(sandbox) {
      if (list()?.sandboxes[sandbox]) return true
      return (await ask('sandbox', { sandbox, fresh: await isFresh(sandbox) }))?.limited === true
    },
    async numbered(sandbox, volume, made) {
      // Docker answers with the one that is there when the name is taken: another project's stays as it is
      const labels = isObj(made.body) && isObj(made.body.Labels) ? made.body.Labels : {}
      if (labels[PROJECT] === sandbox) await ask('volume', { sandbox, volume })
    },
    async start({ id, sandbox, folder, limit, volumes }) {
      const now = list(), has = now?.sandboxes[sandbox]
      if (!now?.hard || !has) return
      if (has.containers.includes(id)) {
        // Its files have their number: it starts whether p9m-quota runs or not. A full one gets a little room for it
        await call(o.socket, 'POST', '/start', 'application/json', Buffer.from(JSON.stringify({ sandbox })), 3000).catch((err: unknown) => o.log(`p9m-quota, before a start of ${sandbox}: ${err instanceof Error ? err.message : String(err)}`))
        return
      }
      // Docker says nowhere which folder a container's own files are in: p9m-quota finds it by a file put there
      const mark = `.p9m-quota-${crypto.randomBytes(16).toString('hex')}`
      const put = await call(o.upstream, 'PUT', `/containers/${id}/archive?path=%2F`, 'application/x-tar', tarOfEmpty(mark))
      if (put.status !== 200) throw new NoLimit(`Docker takes no file into the container (${put.status}${isObj(put.body) && typeof put.body.message === 'string' ? `: ${put.body.message.slice(0, 200)}` : ''})`)
      await ask('container', { sandbox, container: id, folder, mark, limit: parseMemory(limit), volumes: volumes.filter(v => v.startsWith(`${sandbox}_`)) })
    },
  }
}
