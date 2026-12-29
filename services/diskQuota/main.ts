import { execFile } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import { diskDefault } from '../diskUsage'
import { createDiskQuota, QuotaError, type DiskQuota, type Tool } from './quota'

/** Its volume: the socket, which docker-filter asks at, and the list, which docker-filter reads. Nobody else mounts it */
export const QUOTA_DIR = '/run/p9m-quota'
const MAX_BODY = 16 * 1024

/**
 * tool.c, built with the image. It ends before docker-filter stops waiting (2 minutes). The millions of files of an old
 * sandbox take as long as they take: it does not start before they are done
 */
const tool: Tool = (args, takesLong) => new Promise((resolve, reject) => {
  execFile('/usr/local/bin/p9m-disk-quota', args, { maxBuffer: 64 * 1024 * 1024, timeout: takesLong ? 0 : 100_000, killSignal: 'SIGKILL' }, (err, stdout, stderr) => {
    if (err) reject(new Error(`${args[0]}: ${err.killed ? 'not done in time' : err.signal ? `ended by ${err.signal}, as when the memory is not enough` : (stderr || err.message).trim().slice(0, 500)}`))
    else {
      // It came to its end, but not with every file
      if (stderr) console.log(`[quota] ${args[0]}: ${stderr.trim().replace(/[^\x20-\x7e]+/g, ' ').slice(0, 1000)}`)
      resolve(stdout)
    }
  })
})

async function bodyOf(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  let text = ''
  for await (const chunk of req) if ((text += chunk).length > MAX_BODY) throw new QuotaError('too long')
  let body: unknown
  try { body = JSON.parse(text) } catch { throw new QuotaError('not JSON') }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new QuotaError('not an object')
  return body as Record<string, unknown>
}

/** POST /<call>, both ways JSON: 200 with the answer, or `error` in plain words */
export function quotaServer(quota: Pick<DiskQuota, 'call'>, log: (line: string) => void): http.Server {
  return http.createServer((req, res) => {
    const answer = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
    void (async () => {
      if (req.method !== 'POST') throw new QuotaError('only POST')
      return quota.call((req.url ?? '').slice(1), await bodyOf(req))
    })().then(result => answer(200, result), (err: unknown) => {
      const said = (err instanceof Error ? err.message : String(err)).replace(/[^\x20-\x7e]+/g, ' ')
      log(`${(req.url ?? '').replace(/[^\x21-\x7e]/g, '?').slice(0, 50)}: ${said}`)
      answer(err instanceof QuotaError ? 400 : 500, { error: said })
    })
  })
}

/** As PID 1: SIGTERM and SIGINT end it. It listens once every limit is set */
export function runAsProcess(): void {
  const log = (line: string) => console.log(`[quota] ${line}`)
  const { bytes, warnings } = diskDefault()
  for (const w of warnings) log(`WARNING: ${w}`)
  const socket = `${QUOTA_DIR}/quota.sock`
  const quota = createDiskQuota({ places: { docker: '/host/docker', containerd: '/host/containerd', sandboxes: '/host/sandboxes' }, file: `${QUOTA_DIR}/numbers.json`, tool, defaultLimit: bytes, log })
  const server = quotaServer(quota, log)
  void quota.start().then(() => {
    fs.rmSync(socket, { force: true })
    server.listen(socket, () => fs.chmodSync(socket, 0o600))
  }).catch((err: unknown) => { log(`cannot start: ${err instanceof Error ? err.message : String(err)}`); process.exit(1) })
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => { server.close(); process.exit(0) })
}
