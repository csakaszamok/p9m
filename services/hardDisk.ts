import fs from 'node:fs'
import http from 'node:http'
import { dockerSocketPath } from './dockerClient'
import type { Uses } from './diskQuota/quota'
import { diskLimitIn, type HardDisks } from './diskUsage'
import { composePathOf } from './sleepSettings'

/**
 * The sandboxes' hard disk limits, for the executor: what the kernel counted for each, and another limit for one. Asked
 * of p9m-quota (services/diskQuota) by way of docker-filter, on its socket for the executor.
 */

/** docker-filter's answer; null: it knows no such call, so this is Docker's own socket */
function ask(method: string, path: string, body?: object, timeout = 100_000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const text = body ? JSON.stringify(body) : ''
    const req = http.request({ socketPath: dockerSocketPath(), method, path, headers: { host: 'docker', 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) }, agent: false, timeout }, res => {
      let said = ''
      res.setEncoding('utf8').on('data', (c: string) => { said += c })
      res.on('error', reject)
      res.on('end', () => {
        if (res.statusCode === 404) { resolve(null); return }
        try {
          const answer = JSON.parse(said) as { message?: string }
          if (res.statusCode === 200) resolve(answer)
          else reject(new Error(answer.message ?? `docker-filter answered ${res.statusCode}`))
        } catch (err) { reject(err as Error) }
      })
    })
    req.on('timeout', () => req.destroy(new Error('docker-filter did not answer in time')))
    req.on('error', reject)
    req.end(text)
  })
}

const NONE: Uses = { hard: false, why: null, sandboxes: {} }
/** Every open page of the console asks for the list again and again: one answer is good for all of them for so long */
const FRESH_MS = 2000
let last: HardDisks | null = null, asked = -Infinity, failed = '', under: Promise<void> | null = null

/** What the kernel counted; the last that is known while p9m-quota does not answer; null: nothing is known yet */
export async function hardDisks(): Promise<HardDisks | null> {
  if (performance.now() - asked > FRESH_MS) {
    await (under ??= ask('GET', '/p9m/disks', undefined, 10_000).then(said => {
      last = { ...(said as Uses | null ?? NONE), at: new Date().toISOString() }
      failed = ''
    }).catch((err: unknown) => {
      const why = err instanceof Error ? err.message : String(err)
      if (why !== failed) console.warn(`[disk] what the sandboxes use is not known now: ${why}`)
      failed = why
    }).finally(() => { asked = performance.now(); under = null }))
  }
  return last
}

/** null: the default, SANDBOX_DISK. One without a number yet gets the limit with it */
export async function setHardLimit(name: string, limit: number | null): Promise<void> {
  await ask('POST', `/p9m/disks/${name}`, { limit })
  asked = -Infinity
}

/**
 * The limit in a sandbox's compose file is the one that counts. The kernel has another one after the first start of a
 * sandbox from before the limits, whose container was made with an earlier one
 */
export async function sameLimits(disks: HardDisks, pathOf = composePathOf): Promise<void> {
  for (const [name, { limit, held }] of Object.entries(disks.sandboxes)) {
    if (!held) continue
    try {
      const own = diskLimitIn(fs.readFileSync(pathOf(name), 'utf8'))
      if (own !== limit) await setHardLimit(name, own)
    } catch (err) {
      // Being made or removed: it has no file
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`[disk] ${name}: its limit is not the one in its settings yet: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}

/** Tests */
export function _resetHardDisks(): void { last = null; asked = -Infinity; failed = ''; under = null }
