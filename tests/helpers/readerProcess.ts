import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { ROOT } from './importGraph'

export interface ReaderProcess {
  ops: string; web: string; blamed: string
  child: ChildProcess
  /** What it wrote so far */
  said(): string
  /** Its end: the signal or the exit code */
  end: Promise<string | number | null>
  /** Resident memory, in MiB */
  memory(): number
}

/** The reader as in its container, with its files in dir; there no init is needed: it is no process 1 */
export async function readerProcess(dir: string): Promise<ReaderProcess> {
  const ops = path.join(dir, 'inner.sock'), web = path.join(dir, 'carry.sock')
  for (const f of [ops, web]) fs.rmSync(f, { force: true })
  const child = spawn(process.execPath, ['--no-warnings', '--experimental-transform-types', '--import', pathToFileURL(path.join(ROOT, 'tests/helpers/readerHooks.mjs')).href, path.join(ROOT, 'services/inner/run.ts')], {
    cwd: ROOT, env: { PATH: process.env.PATH, P9M_INNER_SOCKET: ops, P9M_INNER_CARRY: web, NODE_OPTIONS: '--max-old-space-size=400' }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  // A test that is cut off while this starts has nothing to end it by
  process.once('exit', () => { child.kill('SIGKILL') })
  let out = '', over = false
  for (const s of [child.stdout!, child.stderr!]) s.on('data', c => { out += c })
  const end = new Promise<string | number | null>(r => child.once('exit', (code, signal) => { over = true; r(signal ?? code) }))
  for (let i = 0; i < 600 && !out.includes('listening'); i++) {
    if (over) throw new Error(`the reader ended: ${out}`)
    await new Promise(r => setTimeout(r, 50))
  }
  return {
    ops, web, child, end, blamed: path.join(dir, 'blamed.json'), said: () => out,
    memory: () => Number(/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${child.pid}/status`, 'utf8'))![1]) / 1024,
  }
}
