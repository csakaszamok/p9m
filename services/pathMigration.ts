import fs from 'fs'
import { composeCreate, composeDown, composeUp } from './compose'
import { getSandboxState, resolveHostSandboxesDir } from './docker'
import path from 'path'
import { entriesIn, listSandboxDirs } from './sandboxPaths'
import { skipHeld } from './hold'
import { skipNotMadeAgain } from './executor/notMadeAgain'
import { BASES_DIR } from './dockerFilter/p9mRules'
import { assertMountsAllowed } from './executor/ownFolders'
import { overlayVolumes, type Docker } from './executor/systemBase'

// The sandbox files a template bind-mounts from ${sandbox_dir}/ (= <host dir>/<name>/)
const MOUNTED = '(?:certs|daemon\\.json|frps\\.toml|inner|instance-name)'
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * The host directory the sandbox's bind mounts point into (the part before `/<name>/`), or null. One made since 0.26 has no
 * such mount: only a sysbox-vm sandbox still names the host's path then, in its overlays' options.
 */
export function mountedUsersDir(text: string, name: string): string | null {
  const m = text.match(new RegExp(`^\\s*-\\s*["']?(.+?)/${escapeRegExp(name)}/${MOUNTED}`, 'm'))
    ?? text.match(new RegExp(`\\bupperdir=([^,\\n]+?)/${escapeRegExp(name)}/system/`))
  return m ? m[1] : null
}

// The admin's host mounts (services/hostMounts.ts): a long-syntax `source:` and the p9m.mounts label, never moved
const HOST_MOUNT_LINE = /^\s*(?:-\s+)?(?:source|["']?p9m\.mounts["']?):/

/** The compose file with every `<from>/<name>/` bind source moved to `<to>/<name>/` (the host mounts left as they are). */
export function withUsersDir(text: string, name: string, from: string, to: string): string {
  return text.split('\n').map(line => HOST_MOUNT_LINE.test(line) ? line : line.split(`${from}/${name}/`).join(`${to}/${name}/`)).join('\n')
}

/** The overlay's lower folder (opt/sandboxes/.Bases/…) moved as the sandbox's own folder is: from and to are <sandboxes>/<owner>. */
export function withBasesDir(text: string, from: string, to: string): string {
  return text.split(`${path.posix.dirname(from)}/${BASES_DIR}/`).join(`${path.posix.dirname(to)}/${BASES_DIR}/`)
}

const docker: Docker = async args => (await import('node:util')).promisify((await import('node:child_process')).execFile)('docker', args)

/**
 * Sandbox compose files hold absolute host paths (${sandbox_dir}), so an install directory that was moved or renamed
 * (or a changed HOST_SANDBOXES_DIR) leaves every sandbox pointing at a directory that no longer has its files: Docker
 * then creates empty directories there and the sandbox fails to start ("not a directory"). Rewrites those paths to the
 * current directory (<host sandboxes dir>/<owner>/<name>/) and recreates the sandbox's containers: started if it was
 * running or its last start failed, otherwise left stopped (asleep); a deep-sleeping one only gets the file rewritten.
 * `flatDir` + `hostDir`: one flat directory whose sandboxes' mounts should point at `hostDir` (tests). Returns the
 * migrated sandbox names.
 */
export async function migrateHostPaths(flatDir?: string, hostDir?: string): Promise<string[]> {
  const host = hostDir ?? await resolveHostSandboxesDir()
  // The resolvers fall back to the container path when they cannot tell: never rewrite to a guess
  if (host === '/opt/sandboxes') return []
  const entries = flatDir === undefined ? listSandboxDirs() : entriesIn(flatDir)
  const migrated: string[] = []
  for (const { name, dir } of entries) {
    const composePath = `${dir}/docker-compose.yml`
    // The owner directory the files are really in (not the label: one it cannot read would point elsewhere)
    const target = flatDir === undefined ? `${host}/${path.posix.basename(path.posix.dirname(dir))}` : host
    let original: string
    try { original = fs.readFileSync(composePath, 'utf8') } catch { continue }
    const from = mountedUsersDir(original, name)
    if (!from || from === target) continue
    if (skipHeld('paths', name, dir) || skipNotMadeAgain('paths', name)) continue
    try {
      // A sysbox-vm sandbox's system folders: the base's path moved too, and its overlay volumes are made again (Docker
      // keeps a volume's options from its create)
      const overlay = original.includes(`/${BASES_DIR}/`)
      const state = await getSandboxState(name)
      // Not taken down when it could not be brought up again
      if (state) {
        try { await assertMountsAllowed(name, original) } catch (err) {
          // Its file still has the old paths: made anew by the unmount it would be refused for those, so not while it is up
          throw new Error(`${err instanceof Error ? err.message : err}. The install folder has moved, so put the sandbox into deep sleep before you unmount it, then restart Purgatorium`)
        }
      }
      fs.writeFileSync(composePath, overlay ? withBasesDir(withUsersDir(original, name, from, target), from, target) : withUsersDir(original, name, from, target))
      if (overlay) {
        await composeDown(composePath)
        for (const volume of (await overlayVolumes(name, docker)).keys()) await docker(['volume', 'rm', volume])
      }
      if (state) {
        if (state.status === 'running' || state.error) await composeUp(composePath)
        else await composeCreate(composePath)
      }
      migrated.push(name)
      console.log(`[paths] ${name}: mounts moved from ${from} to ${target}`)
    } catch (err) {
      fs.writeFileSync(composePath, original) // retried on the next start
      console.error(`[paths] ${name} failed:`, err instanceof Error ? err.message : err)
    }
  }
  return migrated
}
