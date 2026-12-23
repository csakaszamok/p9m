import { dockerode } from './dockerClient'
import { selfContainerId } from './selfContainer'
import { helperCommand } from './helperCommands'

let free: { bytes: number; at: number } | null = null

/** Free space where Docker keeps its volumes (the sandboxes' data): `df` of a throwaway volume, every 10 minutes, or now. */
export async function dockerDiskFree(now = false): Promise<number | null> {
  if (!now && free && Date.now() - free.at < 10 * 60_000) return free.bytes
  try {
    const docker = dockerode()
    const self = await docker.getContainer(selfContainerId()).inspect()
    const { entrypoint, cmd } = helperCommand('disk-free')
    const c = await docker.createContainer({
      Image: self.Image, Entrypoint: entrypoint!, Cmd: cmd, NetworkDisabled: true,
      Volumes: { '/d': {} }, Labels: { 'p9m.helper': 'disk-free' },
    })
    try {
      await c.start()
      await c.wait()
      // df -P: filesystem, size, used, available, capacity%, mount (the log has Docker's frame headers too)
      const kb = Number(/(\d+)\s+(\d+)\s+(\d+)\s+\d+%/.exec((await c.logs({ stdout: true, stderr: false })).toString('utf8'))?.[3])
      if (!Number.isFinite(kb)) return null
      free = { bytes: kb * 1024, at: Date.now() }
      return free.bytes
    } finally {
      await c.remove({ force: true, v: true }).catch(() => {})
    }
  } catch { return null }
}
