import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** check-host.sh's own reading of .env, run in bash. The rest of the script looks at a real host: tests/old-compose.sh */
const script = fs.readFileSync(path.join(__dirname, '..', 'check-host.sh'), 'utf8').replace(/\r\n/g, '\n')

/** What it says of WEB_USER with this line in .env; '' when nothing */
function said(line: string): string {
  const reads = /^env_get\(\).*\n[^]*?(?=^has\(\))/m.exec(script)![0]
  const check = /^ {2}web_user=[^]*?^ {2}esac\n/m.exec(script)![0]
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-host-'))
  fs.writeFileSync(path.join(dir, '.env'), `A=1\n${line}\n`)
  return execFileSync('bash', ['-c', `set -uo pipefail\nfail() { printf '%s' "$1"; }\n${reads}${check}`], { cwd: dir, encoding: 'utf8' })
}

describe('check-host.sh: WEB_USER as docker compose reads it', () => {
  it.each(['', 'WEB_USER=', 'WEB_USER=10001:10001', 'WEB_USER=10001:10001 # the web', 'WEB_USER="10001:10001" # the web', "WEB_USER='10001:10001'", 'WEB_USER=  10001:10001  ', 'WEB_USER=10001:10001\r', 'WEB_USER=""'])('%j: nothing to say', line => {
    expect(said(line)).toBe('')
  })
  // The last two are values of their own for compose too, which Purgatorium then refuses
  it.each([['WEB_USER=0:0', '0:0'], ['WEB_USER="0:0" # root', '0:0'], ["WEB_USER='0:0'", '0:0'], ['WEB_USER=0:0 # root', '0:0'], ['WEB_USER=10001:10001#x', '10001:10001#x'], ['WEB_USER="10001:10001 "', '10001:10001 ']])('%j: refused, by its value', (line, value) => {
    expect(said(line)).toContain(`WEB_USER=${value}: Purgatorium 0.26.0 or later does not start with it`)
  })
})
