import { gvisorServiceOn, hostHasGvisor } from '../defaultRuntime'

/**
 * On Docker Desktop, p9m-gvisor registers gVisor only some seconds after Docker has started: the executor waits for that
 * before its migrations (they leave out what Docker cannot run) and the start of what Docker refused. True at once where
 * that service is not in use; false when the time is up.
 */
export async function waitForGvisor({ withinMs = 120_000, everyMs = 2_000 } = {}): Promise<boolean> {
  if (!gvisorServiceOn()) return true
  const until = Date.now() + withinMs
  // docker info has no time limit of its own: an answer that does not come in time counts as not yet
  const listedInTime = async () => {
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<boolean>(r => { timer = setTimeout(() => r(false), Math.max(0, until - Date.now())) })
    try { return await Promise.race([hostHasGvisor(), late]) } finally { clearTimeout(timer) }
  }
  while (!await listedInTime()) {
    if (Date.now() >= until) {
      console.warn(`[runtime] Docker still does not list gvisor after ${withinMs / 1000} s: see whether p9m-gvisor runs (docker compose ps). gVisor sandboxes do not start until it is listed: a visit or Start brings them up then`)
      return false
    }
    await new Promise(r => setTimeout(r, everyMs))
  }
  return true
}
