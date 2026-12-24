// Used by services/project.ts and by the scripts beside it, which plain node runs
import fs from 'node:fs'

/**
 * What a command prints, saved to a file. Resolves once the command ended well and the file is closed. A failure of
 * either (a full disk above all, which without a listener would end the whole process) ends the command, removes the
 * file and rejects. through: a second program (gzip) that the output goes through; its failure is one too.
 */
export async function saveOutput(proc, file, through) {
  const source = (through ?? proc).stdout
  const out = fs.createWriteStream(file, { mode: 0o600 })
  let failed = null, stderr = '', timer
  proc.stderr?.on('data', d => { stderr += d })
  const written = new Promise(resolve => out.once('close', resolve))
  const stop = err => {
    failed ??= err
    // Read on, to nowhere: a `docker run` that cannot print dies before it passes the signal on to its container
    source.unpipe(out)
    source.resume()
    if (through) { proc.stdout.unpipe(through.stdin); proc.stdout.resume(); through.stdin.destroy() }
    out.destroy()
    proc.kill('SIGTERM')
    timer ??= setTimeout(() => proc.kill('SIGKILL'), 10_000)
  }
  out.on('error', stop)
  const ended = new Promise(resolve => {
    proc.once('error', err => { failed ??= err; out.destroy(); resolve(null) })
    proc.once('close', resolve)
  })
  const passed = !through || new Promise(resolve => {
    through.stdin.on('error', () => {}) // it ended first: its exit code says why
    through.once('error', err => { stop(err); resolve() })
    through.once('close', code => { if (code !== 0) stop(new Error(`${through.spawnfile}: exit ${code}`)); resolve() })
    proc.stdout.pipe(through.stdin)
  })
  source.pipe(out)
  const [code] = await Promise.all([ended, written, passed])
  clearTimeout(timer)
  if (!failed && code === 0) return
  fs.rmSync(file, { force: true })
  throw failed ?? new Error(stderr.trim() || `exit ${code}`)
}
