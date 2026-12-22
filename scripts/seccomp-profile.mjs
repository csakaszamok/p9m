#!/usr/bin/env node
// Makes seccomp/sys-admin-helpers.json, the seccomp profile of the helpers with CAP_SYS_ADMIN (restic's backup and
// restore, the tar of a copy; docs/security.md): Docker's own default, without what the capability adds to it.
//   node scripts/seccomp-profile.mjs           from the copy of Docker's default in tests/fixtures/
//   node scripts/seccomp-profile.mjs --fetch   that copy anew first, of the commit below
// To take a newer default: change the commit, run it with --fetch, and run tests/seccomp.sh, backup.sh and
// clone-sandbox.sh on sysbox.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** github.com/moby/profiles (Apache License 2.0), seccomp/default.json, 2026-11-10 */
export const MOBY_COMMIT = '9ee3204f0d0cfa19ca2c6a7b0fcf5a2b353954ae'
const SOURCE = `https://raw.githubusercontent.com/moby/profiles/${MOBY_COMMIT}/seccomp/default.json`
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const COPY = path.join(ROOT, 'tests', 'fixtures', 'moby-seccomp-default.json')
const PROFILE = path.join(ROOT, 'seccomp', 'sys-admin-helpers.json')

const CAP = 'CAP_SYS_ADMIN'

/**
 * The ioctl requests that are left: what programs and their libc ask of a terminal or a descriptor. Docker allows all,
 * and with CAP_SYS_ADMIN some reach past what is mounted (XFS_IOC_OPEN_BY_HANDLE opens any file of the filesystem by its
 * inode number, FIFREEZE and XFS_IOC_GOINGDOWN stop it) or into a terminal that is not the caller's (TIOCSTI types).
 */
const IOCTLS = [
  0x5401, 0x5402, 0x5403, 0x5404, // TCGETS, TCSETS, TCSETSW, TCSETSF
  0x540f, 0x5413, // TIOCGPGRP, TIOCGWINSZ
  0x541b, 0x5421, 0x5450, 0x5451, // FIONREAD, FIONBIO, FIONCLEX, FIOCLEX
  0x802c542a, // TCGETS2
]
/**
 * A rule for each: one that matches is enough. `value` is the mask, `valueTwo` what must be left. The kernel takes the
 * request as the low 32 bits of the argument, and so do these: musl fills the high ones with the request's sign.
 */
const IOCTL_RULES = IOCTLS.map(request => ({ names: ['ioctl'], action: 'SCMP_ACT_ALLOW', args: [{ index: 1, value: 0xffffffff, valueTwo: request, op: 'SCMP_CMP_MASKED_EQ' }] }))

/**
 * Docker's default as it is for a container without CAP_SYS_ADMIN, whatever the container has: no rule that needs the
 * capability (mount, umount2, unshare, setns, bpf...), and those for containers without it are for all (clone makes no
 * namespace, clone3 answers ENOSYS, so that libc takes clone). And ioctl only as above.
 */
export function profileFrom(dockerDefault) {
  const syscalls = dockerDefault.syscalls.filter(rule => !rule.includes?.caps?.includes(CAP)).map(rule => {
    if (!rule.excludes?.caps?.includes(CAP)) return rule
    const { caps, ...excludes } = rule.excludes
    const others = caps.filter(c => c !== CAP)
    return { ...rule, excludes: others.length ? { ...excludes, caps: others } : excludes }
  })
  const withoutIoctl = syscalls.map(rule => ({ ...rule, names: rule.names.filter(n => n !== 'ioctl') })).filter(rule => rule.names.length)
  return { ...dockerDefault, syscalls: [...withoutIoctl, ...IOCTL_RULES] }
}

// Run as a command, not when a test imports it
if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  if (process.argv.includes('--fetch')) {
    const answer = await fetch(SOURCE)
    if (!answer.ok) { console.error(`seccomp-profile: ${SOURCE}: ${answer.status}`); process.exit(1) }
    fs.writeFileSync(COPY, await answer.text())
  }
  fs.mkdirSync(path.dirname(PROFILE), { recursive: true })
  fs.writeFileSync(PROFILE, `${JSON.stringify(profileFrom(JSON.parse(fs.readFileSync(COPY, 'utf8'))), null, 2)}\n`)
  console.log(`Written: ${path.relative(ROOT, PROFILE)}`)
}
