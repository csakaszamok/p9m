// Used by services/project.ts and by the scripts beside it, which plain node runs
import fs from 'node:fs'

/**
 * What a command prints, saved to a file. Resolves once the command ended well and the file is closed. A failure of
 * either (a full disk above all, which without a listener would end the whole process) ends the command, removes the
 * file and rejects. source: the stream to save, when it is not the command's own output.
 */
export async function saveOutput(proc, file, source = proc.stdout) {
  const out = fs.createWriteStream(file, { mode: 0o600 })
  let failed = null, stderr = '', timer
  proc.stderr?.on('data', d => { stderr += d })
  const written = new Promise(resolve => out.once('close', resolve))
  out.on('error', err => {
    failed ??= err
    // Read on, to nowhere: a `docker run` that cannot print dies before it passes the signal on to its container
    source.unpipe(out)
    source.resume()
    proc.kill('SIGTERM')
    timer = setTimeout(() => proc.kill('SIGKILL'), 10_000)
  })
  const ended = new Promise(resolve => {
    proc.once('error', err => { failed ??= err; out.destroy(); resolve(null) })
    proc.once('close', resolve)
  })
  source.pipe(out)
  const [code] = await Promise.all([ended, written])
  clearTimeout(timer)
  if (!failed && code === 0) return
  fs.rmSync(file, { force: true })
  throw failed ?? new Error(stderr.trim() || `exit ${code}`)
}
